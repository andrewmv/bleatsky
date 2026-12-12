"""The claim -> classify -> record cycle, with the model stubbed out."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest

from bleatsky_worker import db as dbm
from bleatsky_worker.classify import classify_post
from bleatsky_worker.llm import LLMError
from bleatsky_worker.main import State, process_batch

from helpers import add_criterion, apply_schema, insert_post, set_version


class StubLLM:
    """Stands in for LLMClient. Records what it was asked; replays canned answers."""

    def __init__(self, answers=None, error: Exception | None = None):
        self.model = "stub-model"
        self.answers = answers or []
        self.error = error
        self.calls: list[list[dict]] = []

    async def complete_json(self, messages, schema):
        self.calls.append(messages)
        if self.error:
            raise self.error
        return {"results": self.answers}

    async def aclose(self):
        pass


class StubMedia:
    def __init__(self):
        self.fetched: list[str] = []

    async def data_uri(self, url: str) -> str | None:
        self.fetched.append(url)
        return f"data:image/jpeg;base64,FAKE({url})"

    async def aclose(self):
        pass


@pytest.fixture
def state(config, tmp_path: Path) -> State:
    # Materialise a real database file so State's own connection works.
    conn = sqlite3.connect(str(config.db_path))
    apply_schema(conn)
    conn.close()

    s = State(config)
    s.llm = StubLLM()
    s.media = StubMedia()
    return s


def seed(state: State, *, text: str = "vote for X", embed: dict | None = None) -> str:
    add_criterion(state.conn, "c1", "Is this promoting a candidate?")
    set_version(state.conn, "v1")
    insert_post(state.conn, "p1", text=text, embed=embed)
    return "v1"


async def test_a_hidden_verdict_is_recorded_and_the_post_marked_classified(state: State):
    seed(state)
    state.llm.answers = [{"id": "c1", "match": True, "confidence": 0.9, "reason": "endorses X"}]

    assert await process_batch(state) == 1

    row = state.conn.execute("SELECT * FROM verdicts WHERE post_id = 'p1'").fetchone()
    assert row["hidden"] == 1
    assert row["criteria_version"] == "v1"
    assert json.loads(row["per_criterion_json"])["c1"]["reason"] == "endorses X"
    status = state.conn.execute("SELECT status FROM posts WHERE id = 'p1'").fetchone()
    assert status["status"] == "classified"


async def test_a_classified_post_is_not_picked_up_again(state: State):
    seed(state)
    state.llm.answers = [{"id": "c1", "match": False, "confidence": 0.9, "reason": "no"}]
    assert await process_batch(state) == 1
    assert await process_batch(state) == 0, "already classified"


async def test_a_model_failure_retries_then_gives_up(state: State):
    seed(state)
    state.llm.error = LLMError("ollama is down")

    for _ in range(state.config.max_attempts):
        await process_batch(state)

    row = state.conn.execute("SELECT status, attempts, last_error FROM posts").fetchone()
    assert row["status"] == "error"
    assert row["attempts"] == state.config.max_attempts
    assert "ollama is down" in row["last_error"]
    # No verdict was written, so the skeleton's fail-open branch will show the post.
    assert state.conn.execute("SELECT COUNT(*) c FROM verdicts").fetchone()["c"] == 0


async def test_an_errored_post_is_not_retried_forever(state: State):
    seed(state)
    state.llm.error = LLMError("down")
    for _ in range(state.config.max_attempts + 3):
        await process_batch(state)
    # The extra passes must find nothing to claim, not keep hammering a dead model.
    assert len(state.llm.calls) == state.config.max_attempts


async def test_requeueing_errors_makes_them_eligible_again(state: State):
    seed(state)
    state.llm.error = LLMError("down")
    for _ in range(state.config.max_attempts):
        await process_batch(state)

    assert dbm.reset_errors(state.conn) == 1
    state.llm.error = None
    state.llm.answers = [{"id": "c1", "match": False, "confidence": 0.9, "reason": "fine"}]
    assert await process_batch(state) == 1


async def test_nothing_happens_before_the_service_publishes_a_version(state: State):
    add_criterion(state.conn, "c1", "Is this promoting a candidate?")
    insert_post(state.conn, "p1", text="hello")
    # No criteria_version in meta yet.
    assert await process_batch(state) == 0
    assert state.llm.calls == []


async def test_the_newest_post_is_classified_first(state: State):
    add_criterion(state.conn, "c1", "Is this promoting a candidate?")
    set_version(state.conn, "v1")
    insert_post(state.conn, "old", text="old", effective_ts="2026-08-20T00:00:00.000Z")
    insert_post(state.conn, "new", text="new", effective_ts="2026-08-21T00:00:00.000Z")
    state.config = state.config.__class__(**{**state.config.__dict__, "batch_size": 1})
    state.llm.answers = [{"id": "c1", "match": False, "confidence": 0.9, "reason": "no"}]

    await process_batch(state)
    classified = state.conn.execute(
        "SELECT id FROM posts WHERE status = 'classified'"
    ).fetchone()
    assert classified["id"] == "new"


async def test_a_verdict_from_an_older_criteria_version_is_not_reused(state: State):
    seed(state)
    state.llm.answers = [{"id": "c1", "match": True, "confidence": 0.9, "reason": "yes"}]
    await process_batch(state)

    # The user edits a criterion; the service recomputes the version.
    set_version(state.conn, "v2")
    assert dbm.requeue_for_version(state.conn, "v2") == 1
    assert await process_batch(state) == 1

    versions = [
        r["criteria_version"]
        for r in state.conn.execute(
            "SELECT criteria_version FROM verdicts ORDER BY criteria_version"
        )
    ]
    assert versions == ["v1", "v2"], "the old verdict is kept for the decision log"


async def test_with_no_criteria_the_model_is_never_called(state: State):
    set_version(state.conn, "v1")
    insert_post(state.conn, "p1", text="anything")

    assert await process_batch(state) == 1
    assert state.llm.calls == [], "no questions means no reason to spend a GPU second"
    row = state.conn.execute("SELECT hidden FROM verdicts").fetchone()
    assert row["hidden"] == 0, "a mirror with no filters shows everything"


async def test_images_are_sent_to_the_model_and_recorded_on_the_verdict(state: State):
    seed(
        state,
        text="",
        embed={"images": [{"url": "https://cdn.bsky.app/i/1", "alt": "sign"}]},
    )
    state.llm.answers = [{"id": "c1", "match": True, "confidence": 0.9, "reason": "the sign"}]

    await process_batch(state)

    assert state.media.fetched == ["https://cdn.bsky.app/i/1"]
    parts = state.llm.calls[0][1]["content"]
    assert any(p["type"] == "image_url" for p in parts)
    assert state.conn.execute("SELECT used_vision FROM verdicts").fetchone()["used_vision"] == 1


async def test_a_post_with_no_media_records_no_vision(state: State):
    seed(state, text="just words")
    state.llm.answers = [{"id": "c1", "match": False, "confidence": 0.9, "reason": "no"}]
    await process_batch(state)
    assert state.conn.execute("SELECT used_vision FROM verdicts").fetchone()["used_vision"] == 0
    assert state.media.fetched == []


async def test_an_unfetchable_image_still_produces_a_verdict(state: State):
    seed(state, text="x", embed={"images": [{"url": "https://evil.example/x", "alt": ""}]})

    class DeadMedia(StubMedia):
        async def data_uri(self, url):
            return None

    state.media = DeadMedia()
    state.llm.answers = [{"id": "c1", "match": False, "confidence": 0.9, "reason": "text only"}]

    await process_batch(state)
    row = state.conn.execute("SELECT hidden, used_vision FROM verdicts").fetchone()
    assert row["hidden"] == 0 and row["used_vision"] == 0


async def test_an_oversized_image_post_is_shown_unjudged(state: State):
    """Art posts carry the most images, and they are the point of the feed.

    A post whose images will not fit the model's context is passed rather than
    judged on a truncated view of itself.
    """
    from bleatsky_worker.classify import CONTEXT_OVERFLOW_PASS
    from bleatsky_worker.llm import ContextOverflowError

    seed(
        state,
        text="new painting, swipe for detail shots",
        embed={"images": [{"url": f"https://cdn.bsky.app/i/{i}", "alt": ""} for i in range(4)]},
    )
    state.llm.error = ContextOverflowError("exceeds the available context size")

    assert await process_batch(state) == 1

    row = state.conn.execute("SELECT * FROM verdicts").fetchone()
    assert row["hidden"] == 0, "shown, not hidden"
    assert row["note"] == CONTEXT_OVERFLOW_PASS, "recorded as a pass, not an ordinary allow"
    assert row["used_vision"] == 0, "no judgement was actually made"
    assert state.conn.execute(
        "SELECT status FROM posts WHERE id = 'p1'"
    ).fetchone()["status"] == "classified", "settled, not left to the fail-open timer"


async def test_an_oversized_post_records_why_each_criterion_went_unanswered(state: State):
    """The decision log has to be able to explain a pass, or it looks like an allow."""
    from bleatsky_worker.llm import ContextOverflowError

    seed(state, text="art", embed={"images": [{"url": f"https://cdn.bsky.app/i/{i}"} for i in range(4)]})
    state.llm.error = ContextOverflowError("exceeds the available context size")
    await process_batch(state)

    per = json.loads(state.conn.execute("SELECT per_criterion_json FROM verdicts").fetchone()[0])
    assert per["c1"]["answered"] is False
    assert "exceeded the model" in per["c1"]["reason"]
    assert per["c1"]["match"] is False


async def test_an_oversized_post_is_not_retried_on_every_pass(state: State):
    """A pass is a real cached verdict, so the model is not asked again."""
    from bleatsky_worker.llm import ContextOverflowError

    seed(state, text="art", embed={"images": [{"url": "https://cdn.bsky.app/i/1"}]})
    state.llm.error = ContextOverflowError("too big")

    assert await process_batch(state) == 1
    calls_after_first = len(state.llm.calls)
    assert await process_batch(state) == 0, "nothing left pending"
    assert len(state.llm.calls) == calls_after_first


async def test_the_shed_policy_still_judges_on_fewer_images(state: State):
    """The opposite trade-off stays available for anyone who prefers it."""
    from bleatsky_worker.llm import ContextOverflowError

    state.config = state.config.__class__(
        **{**state.config.__dict__, "vision_overflow_policy": "shed"}
    )
    seed(
        state,
        text="four pictures",
        embed={"images": [{"url": f"https://cdn.bsky.app/i/{i}", "alt": ""} for i in range(4)]},
    )

    class OverflowingLLM(StubLLM):
        """Rejects any request carrying more than 3 images, as Ollama does."""

        def __init__(self):
            super().__init__()
            self.image_counts: list[int] = []

        async def complete_json(self, messages, schema):
            parts = messages[1]["content"]
            n = sum(1 for p in parts if p["type"] == "image_url")
            self.image_counts.append(n)
            if n > 3:
                raise ContextOverflowError("exceeds the available context size")
            return {"results": [
                {"id": "c1", "match": False, "confidence": 0.9, "reason": f"saw {n} images"}
            ]}

    state.llm = OverflowingLLM()
    assert await process_batch(state) == 1

    assert state.llm.image_counts == [4, 3], "shed exactly one image, then succeeded"
    row = state.conn.execute("SELECT used_vision, note FROM verdicts").fetchone()
    assert row["used_vision"] == 1, "judged with vision, on three images"
    assert row["note"] is None, "a real judgement, so no pass note"
