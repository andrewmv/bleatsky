"""Trigger-driven batch classification.

The worker used to poll forever, which kept the model resident as a side effect.
On a GPU shared with other workloads that is the whole problem: our ~7.7 GB is
the one block that does not need to be there, because the work is a queue that can
wait.

So classification happens in discrete runs — load, drain, unload — fired by a timer
or by the owner opening the feed. Between runs the GPU is somebody else's.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Awaitable, Callable

from .lifecycle import ModelLifecycle

log = logging.getLogger(__name__)

Trigger = str  # "scheduled" | "demand" | "manual" | "startup"


@dataclass
class RunReport:
    trigger: Trigger
    posts: int = 0
    seconds: float = 0.0
    loaded_model: bool = False
    aborted: str | None = None
    at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())


class BatchRunner:
    """Serialises classification into load/drain/unload cycles.

    `drain(limit)` is injected rather than imported so the runner has no opinion
    about how classification works — it owns *when* the GPU is occupied, nothing
    more. It returns how many posts it handled.
    """

    def __init__(
        self,
        *,
        drain: Callable[[int], Awaitable[int]],
        pending: Callable[[], int],
        lifecycle: ModelLifecycle,
        max_posts: int,
        unload_after: bool,
        demand_debounce_seconds: float,
        keep_loaded: Callable[[], bool] | None = None,
    ) -> None:
        self._drain = drain
        self._pending = pending
        # Returns True when something else is actively using the model — the test
        # bench, mid-tuning. Unloading under it would cost a reload on every call.
        self._keep_loaded = keep_loaded or (lambda: False)
        self.lifecycle = lifecycle
        self.max_posts = max_posts
        self.unload_after = unload_after
        self.demand_debounce_seconds = demand_debounce_seconds

        self._lock = asyncio.Lock()
        self._rerun: Trigger | None = None
        self._last_demand: float | None = None
        # Set synchronously in trigger(), because asyncio.create_task() only
        # *schedules* the run - the lock is not taken until the loop gets to it, so
        # several triggers in one tick would all see it free and each start a run.
        self._active = False
        # Runs are started detached from the caller, so the task has to be held or
        # shutdown cannot wait for it — closing the HTTP clients underneath an
        # in-flight run fails every post in the batch and burns their retries.
        self._task: asyncio.Task[None] | None = None

        self.running = False
        self.current_trigger: Trigger | None = None
        self.last_run: RunReport | None = None
        self.runs = 0
        self.model_loaded = False

    async def reconcile(self) -> bool:
        """Frees the model if it is resident but nobody here is using it.

        On startup the model is often still loaded — left by a previous worker, or
        by Ollama's own keep_alive after the last run. Nothing else would release
        it: a run only unloads what that run loaded, and if the queue happens to be
        empty at startup there is no run at all. Without this, a redeploy leaves
        ~7.7GB held until Ollama's timer happens to expire.

        Returns True if something was unloaded.
        """
        if not self.unload_after or self.running:
            return False
        residency = await self.lifecycle.residency()
        if not residency.loaded:
            return False
        log.info("model was resident at startup and is not in use — unloading")
        await self.lifecycle.unload()
        self.model_loaded = False
        return True

    # -- triggering ---------------------------------------------------------

    def demand_allowed(self, now: float | None = None) -> bool:
        """Whether a demand wake is outside the debounce window.

        The AppView can call getFeedSkeleton several times around a single feed
        open; without this, each one would try to start a run.
        """
        if self.demand_debounce_seconds <= 0:
            return True
        now = now if now is not None else time.monotonic()
        return (
            self._last_demand is None
            or now - self._last_demand >= self.demand_debounce_seconds
        )

    async def trigger(self, source: Trigger) -> str:
        """Requests a run. Returns what was decided, for the caller to log or report.

        Triggers coalesce rather than queue: a request arriving mid-run marks that
        one more pass is wanted afterwards, so a burst of wakes cannot turn into a
        backlog of redundant runs.
        """
        if source == "demand":
            if not self.demand_allowed():
                return "debounced"
            self._last_demand = time.monotonic()

        if self._active:
            self._rerun = source
            return "already running"

        self._active = True
        self._task = asyncio.create_task(self._run_and_rerun(source))
        return "started"

    async def aclose(self) -> None:
        """Waits for an in-flight run to stop before the caller tears anything down.

        Gives the run a moment to finish the post it is on, then cancels. Without
        this a redeploy during a batch surfaces as posts stuck in `error` with
        "Cannot send a request, as the client has been closed".
        """
        task = self._task
        if task is None or task.done():
            return
        self._rerun = None  # do not start another pass on the way out
        try:
            await asyncio.wait_for(asyncio.shield(task), timeout=10.0)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task

    #: Ceiling on how many runs one trigger can chain into. `_rerun` only ever
    #: holds a trigger that arrived mid-run, so in practice this is 1 or 2; the
    #: bound is here so a burst of triggers cannot turn into an unbounded stream of
    #: load/unload cycles.
    MAX_CHAINED_RUNS = 5

    async def _run_and_rerun(self, source: Trigger) -> None:
        try:
            await self.run(source)
            chained = 0
            while self._rerun is not None and chained < self.MAX_CHAINED_RUNS:
                follow_up, self._rerun = self._rerun, None
                chained += 1
                await self.run(follow_up)
            if self._rerun is not None:
                log.warning(
                    "dropping a queued trigger after %d chained runs; "
                    "the schedule will pick the work up",
                    chained,
                )
                self._rerun = None
        finally:
            self._active = False
        # Runs are started detached from the caller, so the task has to be held or
        # shutdown cannot wait for it — closing the HTTP clients underneath an
        # in-flight run fails every post in the batch and burns their retries.
        self._task: asyncio.Task[None] | None = None

    # -- the run ------------------------------------------------------------

    async def run(self, trigger: Trigger = "manual") -> RunReport:
        async with self._lock:
            return await self._run_locked(trigger)

    async def _run_locked(self, trigger: Trigger) -> RunReport:
        report = RunReport(trigger=trigger)

        # Nothing to do: never touch the GPU at all. At 3am this is every run.
        if self._pending() == 0:
            log.debug("%s trigger: nothing pending, model left unloaded", trigger)
            self.last_run = report
            return report

        started = time.monotonic()
        self.running = True
        self.current_trigger = trigger
        try:
            if not await self.lifecycle.preload():
                report.aborted = "could not load model"
                log.warning("%s trigger: model would not load, leaving queue", trigger)
                return report

            self.model_loaded = True
            report.loaded_model = True

            residency = await self.lifecycle.residency()
            if residency.loaded and not residency.fully_on_gpu:
                # Running from CPU would hold the GPU far longer for the same
                # verdicts, and starve whatever actually took the VRAM.
                report.aborted = (
                    f"only {residency.vram_fraction:.0%} of the model fits in VRAM"
                )
                log.warning(
                    "%s trigger: aborting, %s — something else is holding the GPU",
                    trigger,
                    report.aborted,
                )
                return report

            report.posts = await self._drain(self.max_posts)
            log.info(
                "%s run: classified %d post(s) in %.1fs",
                trigger,
                report.posts,
                time.monotonic() - started,
            )
            # A capped run deliberately stops there. The cap exists to bound how
            # long the GPU is held in one stretch, so chaining another run would
            # re-load the model it just released and undo the point of it. The
            # backlog continues on the next scheduled trigger.
            if report.posts >= self.max_posts and self._pending() > 0:
                log.info(
                    "%s run hit the %d-post cap with %d still pending; "
                    "resuming on the next trigger",
                    trigger,
                    self.max_posts,
                    self._pending(),
                )
            return report
        finally:
            report.seconds = time.monotonic() - started
            self.running = False
            self.current_trigger = None
            self.runs += 1
            self.last_run = report
            # In `finally` so a crash mid-batch still frees the VRAM.
            if self.unload_after and report.loaded_model:
                if self._keep_loaded():
                    log.info("leaving model loaded: interactive use in progress")
                else:
                    await self.lifecycle.unload()
                    self.model_loaded = False


async def scheduled_loop(runner: BatchRunner, interval_seconds: float) -> None:
    """Fires the runner on a fixed interval."""
    log.info(
        "batch schedule: every %.0f min, up to %d posts per run, unload after: %s",
        interval_seconds / 60,
        runner.max_posts,
        runner.unload_after,
    )
    while True:
        await asyncio.sleep(interval_seconds)
        try:
            await runner.trigger("scheduled")
        except Exception:  # noqa: BLE001 - the schedule must survive a bad run
            log.exception("scheduled trigger failed")
