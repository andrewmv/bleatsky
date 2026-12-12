"""Worker entrypoint: the classification loop plus a small HTTP surface.

The loop and the API share one process because they share one model. Serialising
every model call through a single worker is deliberate — a consumer GPU holding one
VLM has no spare capacity for concurrent requests, and queueing here is cheaper than
thrashing VRAM.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import sqlite3
import time
from typing import Any

import httpx
import uvicorn
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from . import db as dbm
from .classify import CONTEXT_OVERFLOW_PASS, classify_post, decide
from .config import Config, load_config
from .lifecycle import ModelLifecycle
from .llm import LLMClient, LLMError
from .media import MediaCache
from .runner import BatchRunner, scheduled_loop
from .prompt import build_messages, response_schema

logging.basicConfig(
    level=logging.INFO, format="%(asctime)s [worker] %(levelname)s %(message)s"
)
log = logging.getLogger("bleatsky_worker")


class State:
    def __init__(self, config: Config) -> None:
        self.config = config
        self.conn: sqlite3.Connection = dbm.connect(config.db_path)
        self.llm = LLMClient(
            base_url=config.llm_base_url,
            api_key=config.llm_api_key,
            model=config.llm_model,
            timeout_seconds=config.llm_timeout_seconds,
            max_retries=config.llm_max_retries,
        )
        self.media = MediaCache(
            config.media_cache_dir,
            config.vision_max_edge,
            ttl_hours=config.media_cache_ttl_hours,
        )
        # Only used when FETCH_LINKED_PAGES is on; kept here so it is created once.
        self.http = httpx.AsyncClient(timeout=httpx.Timeout(15.0))
        self.lifecycle = ModelLifecycle(
            native_url=config.llm_native_url,
            model=config.llm_model,
            enabled=config.unload_after_batch,
            timeout_seconds=config.llm_timeout_seconds,
        )
        # Set in serve(); the runner needs `self` to build its drain callback.
        self.runner: BatchRunner | None = None
        #: Last time a request needed the model interactively (the test bench).
        self.last_interactive: float | None = None
        self.processed = 0
        self.hidden = 0
        self.overflow_passed = 0
        self.failures = 0
        self.last_error: str | None = None
        self.recent_latencies: list[int] = []

    def interactive_recently(self, window_seconds: float = 180.0) -> bool:
        """True if the test bench used the model in the last few minutes.

        Prompt tuning is a burst of calls; unloading between them would add a
        reload to each. Ollama's own keep_alive expires the model shortly after the
        burst ends, so nothing stays resident indefinitely because of this.
        """
        if self.last_interactive is None:
            return False
        return (time.monotonic() - self.last_interactive) < window_seconds

    def note(self, latency_ms: int) -> None:
        self.recent_latencies.append(latency_ms)
        if len(self.recent_latencies) > 100:
            self.recent_latencies.pop(0)

    @property
    def p50_latency_ms(self) -> int | None:
        if not self.recent_latencies:
            return None
        ordered = sorted(self.recent_latencies)
        return ordered[len(ordered) // 2]

    async def aclose(self) -> None:
        await self.llm.aclose()
        await self.media.aclose()
        await self.http.aclose()
        await self.lifecycle.aclose()
        self.conn.close()


async def process_batch(state: State, limit: int | None = None) -> int:
    """Classifies one batch. Returns how many posts were handled."""
    config = state.config
    version = dbm.criteria_version(state.conn)
    if not version:
        # The service computes and stores the version. Until it has started once,
        # there is nothing to key verdicts against, so wait rather than guess.
        log.info("waiting for the service to publish a criteria_version")
        return 0

    criteria = dbm.load_criteria(state.conn)
    size = config.batch_size if limit is None else min(config.batch_size, limit)
    posts = dbm.claim_pending(state.conn, size, config.max_attempts)
    if not posts:
        return 0

    for post in posts:
        try:
            verdict = await classify_post(
                post, criteria, state.llm, config, state.media, state.http
            )
        except LLMError as exc:
            state.failures += 1
            state.last_error = str(exc)
            dbm.record_failure(state.conn, post.id, str(exc), config.max_attempts)
            log.warning("classification failed for %s: %s", post.uri, exc)
            continue
        except Exception as exc:  # noqa: BLE001 - one bad post must not kill the loop
            state.failures += 1
            state.last_error = str(exc)
            dbm.record_failure(state.conn, post.id, repr(exc), config.max_attempts)
            log.exception("unexpected error classifying %s", post.uri)
            continue

        dbm.record_verdict(
            state.conn,
            post_id=post.id,
            version=version,
            hidden=verdict.hidden,
            per_criterion=verdict.per_criterion,
            model=verdict.model,
            used_vision=verdict.used_vision,
            latency_ms=verdict.latency_ms,
            note=verdict.note,
        )
        state.processed += 1
        state.note(verdict.latency_ms)
        if verdict.note == CONTEXT_OVERFLOW_PASS:
            state.overflow_passed += 1
        if verdict.hidden:
            state.hidden += 1
            log.info(
                "hid %s (%s) in %dms", post.uri, ", ".join(verdict.matched), verdict.latency_ms
            )

    return len(posts)


async def media_sweep_loop(state: State) -> None:
    """Prunes the image cache periodically.

    Runs on its own schedule rather than inside the classification loop: the sweep
    walks the whole cache directory, and doing that between batches would stall
    classification for no reason.
    """
    if state.config.media_cache_ttl_hours <= 0:
        log.info("media cache pruning disabled")
        return
    while True:
        try:
            await asyncio.to_thread(state.media.prune)
        except Exception:  # noqa: BLE001 - a failed sweep must not kill the worker
            log.exception("media cache sweep failed")
        await asyncio.sleep(max(600, state.config.media_cache_ttl_hours * 3600 / 8))


async def drain(state: State, limit: int) -> int:
    """Classifies up to `limit` posts, then returns.

    Called by the runner while the model is loaded. Returning promptly matters: the
    caller unloads the model afterwards, so time spent here is time the GPU is
    unavailable to whatever else shares it.
    """
    handled = 0
    while handled < limit:
        try:
            done = await process_batch(state, limit - handled)
        except sqlite3.Error as exc:
            log.error("database error, ending run early: %s", exc)
            state.last_error = str(exc)
            break
        if done == 0:
            break
        handled += done
    return handled


# ---------------------------------------------------------------------------
# HTTP surface: the test bench and the status the web UI displays.
# ---------------------------------------------------------------------------


class TestCriterion(BaseModel):
    id: str
    question: str
    threshold: float = 0.5


class ClassifyRequest(BaseModel):
    """Either a stored post (`post_id`) or ad-hoc text, plus criteria to try."""

    post_id: str | None = None
    text: str | None = None
    author_handle: str | None = None
    image_urls: list[str] = Field(default_factory=list)
    criteria: list[TestCriterion] | None = None


def _cache_usage(state: State) -> dict[str, Any]:
    files, total = state.media.usage()
    return {
        "files": files,
        "bytes": total,
        "ttl_hours": state.config.media_cache_ttl_hours,
    }


def build_app(state: State) -> FastAPI:
    app = FastAPI(title="bleatsky-worker", docs_url=None, redoc_url=None)

    @app.get("/health")
    async def health() -> dict[str, Any]:
        llm = await state.llm.health()
        version = dbm.criteria_version(state.conn)
        runner = state.runner
        last = runner.last_run if runner else None
        residency = await state.lifecycle.residency()
        return {
            "model": {
                # The GPU being free between runs is the point of the exercise, so
                # it has to be visible rather than inferred.
                "loaded": bool(runner and runner.model_loaded),
                # What the model server actually reports, independent of our own
                # bookkeeping. If these disagree, the bookkeeping is wrong.
                "resident": residency.loaded,
                "vram_fraction": round(residency.vram_fraction, 3),
                "running": bool(runner and runner.running),
                "trigger": runner.current_trigger if runner else None,
                "unload_after_batch": state.config.unload_after_batch,
                "lifecycle_supported": state.lifecycle.supported,
                "interval_minutes": state.config.batch_interval_minutes,
                "max_posts_per_run": state.config.batch_max_posts,
                "runs": runner.runs if runner else 0,
                "last_run": (
                    {
                        "at": last.at,
                        "trigger": last.trigger,
                        "posts": last.posts,
                        "seconds": round(last.seconds, 1),
                        "loaded_model": last.loaded_model,
                        "aborted": last.aborted,
                    }
                    if last
                    else None
                ),
            },
            "ok": llm.get("reachable", False),
            "llm": llm,
            "criteria_version": version,
            "queue_depth": dbm.pending_count(state.conn, state.config.max_attempts),
            "overflow_policy": state.config.vision_overflow_policy,
            "reclassify_window_hours": state.config.reclassify_window_hours,
            "media_cache": _cache_usage(state),
            "overflow_passed": state.overflow_passed,
            "processed": state.processed,
            "hidden": state.hidden,
            "failures": state.failures,
            "last_error": state.last_error,
            "p50_latency_ms": state.p50_latency_ms,
            "vision_mode": state.config.vision_mode,
        }

    @app.post("/classify")
    async def classify(req: ClassifyRequest) -> dict[str, Any]:
        """Runs criteria against a post immediately — the UI's test bench.

        Deliberately does not write a verdict. The point is to let the user iterate
        on prompt wording without polluting the cache or the decision log.
        """
        criteria = (
            [dbm.Criterion(c.id, c.question, c.threshold) for c in req.criteria]
            if req.criteria is not None
            else dbm.load_criteria(state.conn)
        )
        if not criteria:
            raise HTTPException(400, "no criteria to evaluate")

        if req.post_id:
            post = dbm.get_post(state.conn, req.post_id)
            if post is None:
                raise HTTPException(404, f"no such post: {req.post_id}")
        elif req.text is not None:
            embed: dict[str, Any] = {
                "images": [{"url": u, "alt": ""} for u in req.image_urls]
            }
            post = dbm.Post(
                id="(test)",
                uri="(test)",
                author_handle=req.author_handle or "test.bsky.social",
                author_did="did:test",
                text=req.text,
                embed=embed,
                attempts=0,
            )
        else:
            raise HTTPException(400, "provide either post_id or text")

        # The test bench loads the model implicitly via /v1. Record that so a
        # batch finishing mid-session does not unload it under an active tuner;
        # Ollama's own keep_alive expires it soon enough afterwards.
        state.last_interactive = time.monotonic()
        try:
            verdict = await classify_post(
                post, criteria, state.llm, state.config, state.media, state.http
            )
        except LLMError as exc:
            raise HTTPException(503, str(exc)) from exc

        return {
            "hidden": verdict.hidden,
            "matched": verdict.matched,
            "per_criterion": verdict.per_criterion,
            "model": verdict.model,
            "used_vision": verdict.used_vision,
            "latency_ms": verdict.latency_ms,
            "note": verdict.note,
            "rendered_prompt": build_messages(post, criteria)[1]["content"][0]["text"],
        }

    @app.post("/wake")
    async def wake(source: str = "demand") -> dict[str, Any]:
        """Asks for a classification run now — the owner opened the feed.

        Debounced and coalesced inside the runner, so the caller can fire this
        freely without reasoning about whether a run is already going.

        This cannot freshen the view that triggered it: loading and classifying
        takes minutes. It makes the *next* refresh clean.
        """
        runner = state.runner
        if runner is None:
            raise HTTPException(503, "runner not ready")
        if not state.config.demand_wake_enabled and source == "demand":
            return {"outcome": "disabled"}
        outcome = await runner.trigger(source if source in {"demand", "manual"} else "demand")
        return {"outcome": outcome, "pending": dbm.pending_count(
            state.conn, state.config.max_attempts
        )}

    @app.post("/requeue")
    async def requeue(
        scope: str = "stale", window_hours: float | None = None
    ) -> dict[str, Any]:
        """Re-queues posts for classification.

        `errors` retries posts the model previously failed on. Otherwise posts
        lacking a verdict under the current criteria are re-queued: `all` ignores
        any horizon, anything else uses `window_hours` when given and the
        configured re-classification window when not.

        `window_hours` exists because the service, not the worker, is the authority
        on the feed window — this endpoint is the primitive, and the caller decides
        which horizon it means.
        """
        if scope == "errors":
            requeued = dbm.reset_errors(state.conn)
            if requeued and state.runner:
                await state.runner.trigger("manual")
            return {"requeued": requeued, "scope": scope}
        version = dbm.criteria_version(state.conn)
        if not version:
            raise HTTPException(409, "no criteria_version yet")
        if scope == "all":
            window = None
        elif window_hours is not None:
            # A window of zero means "no cutoff", matching FEED_WINDOW_HOURS=0.
            window = window_hours if window_hours > 0 else None
        else:
            window = state.config.reclassify_window_hours
        requeued = dbm.requeue_for_version(state.conn, version, window)
        # Pressing a re-run button should start one, not wait out the interval.
        if requeued and state.runner:
            await state.runner.trigger("manual")
        return {
            "requeued": requeued,
            "window_hours": window,
            "scope": scope,
        }

    @app.get("/stats")
    async def stats() -> dict[str, Any]:
        return dbm.stats(state.conn, dbm.criteria_version(state.conn))

    return app


async def _startup(runner: BatchRunner) -> None:
    await runner.reconcile()
    await runner.trigger("startup")


async def serve() -> None:
    config = load_config()
    state = State(config)

    state.runner = BatchRunner(
        drain=lambda limit: drain(state, limit),
        pending=lambda: dbm.pending_count(state.conn, config.max_attempts),
        lifecycle=state.lifecycle,
        max_posts=config.batch_max_posts,
        unload_after=config.unload_after_batch,
        demand_debounce_seconds=config.demand_wake_debounce_seconds,
        keep_loaded=lambda: state.interactive_recently(),
    )

    app = build_app(state)

    server = uvicorn.Server(
        uvicorn.Config(
            app,
            host=config.host,
            port=config.port,
            log_level="warning",
            access_log=False,
        )
    )
    log.info(
        "classifier ready: model=%s at %s, vision=%s",
        config.llm_model,
        config.llm_base_url,
        config.vision_mode,
    )
    tasks = [
        # Release anything left resident by a previous worker, then catch up on
        # what arrived while we were down, then settle into the schedule.
        asyncio.create_task(_startup(state.runner)),
        asyncio.create_task(
            scheduled_loop(state.runner, config.batch_interval_minutes * 60)
        ),
        asyncio.create_task(media_sweep_loop(state)),
    ]
    try:
        await server.serve()
    finally:
        # Stop scheduling new work first, then let any in-flight run finish, and
        # only then close the clients it is using.
        for task in tasks:
            task.cancel()
        for task in tasks:
            with contextlib.suppress(asyncio.CancelledError):
                await task
        if state.runner is not None:
            await state.runner.aclose()
        await state.aclose()


def run() -> None:
    asyncio.run(serve())


if __name__ == "__main__":
    run()
