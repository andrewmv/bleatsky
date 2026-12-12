"""The load/drain/unload cycle. The GPU being free between runs is the point."""

from __future__ import annotations

import asyncio

import pytest

from bleatsky_worker.lifecycle import ModelLifecycle, Residency, native_url_from
from bleatsky_worker.runner import BatchRunner


class FakeLifecycle:
    """Records the order of lifecycle calls against classification."""

    def __init__(self, residency: Residency | None = None, preload_ok: bool = True):
        self.events: list[str] = []
        self.preload_ok = preload_ok
        self._residency = residency or Residency(loaded=True, size=100, size_vram=100)
        self.supported = True

    async def preload(self) -> bool:
        self.events.append("preload")
        return self.preload_ok

    async def unload(self) -> bool:
        self.events.append("unload")
        return True

    async def residency(self) -> Residency:
        return self._residency


def build(lifecycle, pending: int, drained=None, **kw) -> tuple[BatchRunner, list]:
    state = {"pending": pending}
    calls: list[int] = []

    async def drain(limit: int) -> int:
        calls.append(limit)
        lifecycle.events.append("drain")
        n = drained(limit) if drained else min(limit, state["pending"])
        state["pending"] = max(0, state["pending"] - n)
        return n

    runner = BatchRunner(
        drain=drain,
        pending=lambda: state["pending"],
        lifecycle=lifecycle,
        max_posts=kw.pop("max_posts", 500),
        unload_after=kw.pop("unload_after", True),
        demand_debounce_seconds=kw.pop("demand_debounce_seconds", 0),
        **kw,
    )
    return runner, calls


async def test_the_model_is_loaded_before_and_unloaded_after_classifying():
    lc = FakeLifecycle()
    runner, _ = build(lc, pending=10)
    report = await runner.run("scheduled")

    assert lc.events == ["preload", "drain", "unload"]
    assert report.posts == 10
    assert report.loaded_model is True
    assert runner.model_loaded is False, "VRAM released"


async def test_an_empty_queue_never_touches_the_gpu():
    # At 3am this is every run. Loading 7.7GB to discover there is nothing to do
    # would defeat the entire exercise.
    lc = FakeLifecycle()
    runner, _ = build(lc, pending=0)
    report = await runner.run("scheduled")

    assert lc.events == []
    assert report.loaded_model is False
    assert report.posts == 0


async def test_the_model_is_unloaded_even_when_classification_raises():
    lc = FakeLifecycle()

    def explode(limit):
        raise RuntimeError("model fell over mid-batch")

    runner, _ = build(lc, pending=10, drained=explode)
    with pytest.raises(RuntimeError):
        await runner.run("scheduled")

    assert lc.events == ["preload", "drain", "unload"], "unload happened anyway"
    assert runner.model_loaded is False


async def test_a_model_that_will_not_load_leaves_the_queue_alone():
    lc = FakeLifecycle(preload_ok=False)
    runner, _ = build(lc, pending=10)
    report = await runner.run("scheduled")

    assert "drain" not in lc.events
    assert report.aborted == "could not load model"
    # Posts stay pending, so the feed's grace period fail-opens them rather than
    # the feed silently freezing.
    assert report.posts == 0


async def test_a_partial_cpu_offload_aborts_the_run():
    # Ollama does not error when VRAM is short - it offloads to CPU and runs an
    # order of magnitude slower, holding the GPU *longer* for the same verdicts.
    lc = FakeLifecycle(residency=Residency(loaded=True, size=100, size_vram=40))
    runner, _ = build(lc, pending=10)
    report = await runner.run("scheduled")

    assert lc.events == ["preload", "unload"], "never classified, and freed the GPU"
    assert report.aborted is not None and "40%" in report.aborted


async def test_a_capped_run_stops_there_rather_than_reloading():
    # The cap bounds how long the GPU is held in one stretch. Chaining another run
    # would re-load the model it just released and defeat that; the backlog waits
    # for the next scheduled trigger.
    lc = FakeLifecycle()
    runner, calls = build(lc, pending=1200, max_posts=500)
    report = await runner.run("scheduled")

    assert calls == [500], "asked to drain at most the cap"
    assert report.posts == 500
    assert runner._rerun is None, "no follow-up queued"
    assert lc.events == ["preload", "drain", "unload"], "one occupation of the GPU"


async def test_unload_can_be_disabled_for_the_old_always_resident_behaviour():
    lc = FakeLifecycle()
    runner, _ = build(lc, pending=5, unload_after=False)
    await runner.run("scheduled")
    assert lc.events == ["preload", "drain"]


async def test_the_model_is_left_loaded_while_someone_is_tuning():
    lc = FakeLifecycle()
    runner, _ = build(lc, pending=5, keep_loaded=lambda: True)
    await runner.run("scheduled")
    assert lc.events == ["preload", "drain"], "no unload under an active tuner"


# -- triggering -------------------------------------------------------------


async def test_triggers_coalesce_instead_of_stacking():
    lc = FakeLifecycle()
    runner, calls = build(lc, pending=40)

    # Fire several at once; they must not become several concurrent runs.
    results = await asyncio.gather(*(runner.trigger("demand") for _ in range(5)))
    while runner._active:
        await asyncio.sleep(0.01)

    assert results.count("started") == 1, f"exactly one run started, got {results}"
    assert results.count("already running") == 4
    # One run, plus at most one coalesced follow-up for the triggers that arrived
    # while it was going. Never five.
    assert lc.events.count("preload") <= 2, f"too many loads: {lc.events}"


async def test_a_demand_wake_is_debounced():
    lc = FakeLifecycle()
    runner, _ = build(lc, pending=5, demand_debounce_seconds=300)

    assert await runner.trigger("demand") == "started"
    assert await runner.trigger("demand") == "debounced", "second open inside the window"


async def test_a_scheduled_run_ignores_the_demand_debounce():
    # The debounce exists to stop the AppView's repeated calls turning into runs,
    # not to suppress the schedule.
    lc = FakeLifecycle()
    runner, _ = build(lc, pending=5, demand_debounce_seconds=300)
    await runner.trigger("demand")
    while runner._active:
        await asyncio.sleep(0.01)
    assert await runner.trigger("scheduled") == "started"


async def test_demand_allowed_reports_the_window():
    lc = FakeLifecycle()
    runner, _ = build(lc, pending=5, demand_debounce_seconds=60)
    assert runner.demand_allowed() is True
    await runner.trigger("demand")
    assert runner.demand_allowed() is False
    assert runner.demand_allowed(now=runner._last_demand + 61) is True


# -- lifecycle helpers ------------------------------------------------------


def test_the_native_url_is_derived_by_stripping_the_openai_suffix():
    assert native_url_from("http://h:11434/v1") == "http://h:11434"
    assert native_url_from("http://h:11434/v1/") == "http://h:11434"
    assert native_url_from("http://h:11434") == "http://h:11434"


def test_residency_flags_a_partial_offload():
    assert Residency(loaded=True, size=100, size_vram=100).fully_on_gpu is True
    assert Residency(loaded=True, size=100, size_vram=99).fully_on_gpu is False
    assert Residency(loaded=False).fully_on_gpu is False
    assert Residency(loaded=True, size=100, size_vram=25).vram_fraction == 0.25


# -- startup reconciliation -------------------------------------------------


async def test_a_model_left_resident_at_startup_is_released():
    # A redeploy leaves the model loaded from the previous worker. A run only
    # unloads what it loaded, and an empty queue means no run at all — so without
    # this, ~7.7GB stays held until Ollama's own timer happens to expire.
    lc = FakeLifecycle(residency=Residency(loaded=True, size=100, size_vram=100))
    runner, _ = build(lc, pending=0)

    assert await runner.reconcile() is True
    assert lc.events == ["unload"]


async def test_reconcile_does_nothing_when_the_model_is_already_free():
    lc = FakeLifecycle(residency=Residency(loaded=False))
    runner, _ = build(lc, pending=0)
    assert await runner.reconcile() is False
    assert lc.events == []


async def test_reconcile_respects_the_keep_resident_setting():
    lc = FakeLifecycle(residency=Residency(loaded=True, size=100, size_vram=100))
    runner, _ = build(lc, pending=0, unload_after=False)
    assert await runner.reconcile() is False
    assert lc.events == []


async def test_shutdown_waits_for_an_in_flight_run():
    # A redeploy mid-batch used to close the HTTP clients under a detached run
    # task, failing every post in it and burning their retries: 22 posts reached
    # `error` status with "Cannot send a request, as the client has been closed".
    lc = FakeLifecycle()
    finished = asyncio.Event()

    async def slow_drain(limit):
        lc.events.append("drain")
        await asyncio.sleep(0.05)
        finished.set()
        return 1

    runner = BatchRunner(
        drain=slow_drain, pending=lambda: 1, lifecycle=lc,
        max_posts=10, unload_after=True, demand_debounce_seconds=0,
    )
    assert await runner.trigger("scheduled") == "started"
    await runner.aclose()

    assert finished.is_set(), "the run was allowed to finish"
    assert lc.events == ["preload", "drain", "unload"], "and still freed the GPU"


async def test_shutdown_is_a_no_op_when_nothing_is_running():
    lc = FakeLifecycle()
    runner, _ = build(lc, pending=0)
    await runner.aclose()
    assert lc.events == []


async def test_a_full_queue_cannot_spin_the_gpu():
    # A run that always fills its cap against a queue that never empties used to
    # chain forever: 494 load/unload cycles in 50ms.
    lc = FakeLifecycle()

    async def drain(limit):
        lc.events.append("drain")
        await asyncio.sleep(0.001)
        return limit

    runner = BatchRunner(
        drain=drain, pending=lambda: 999, lifecycle=lc,
        max_posts=1, unload_after=True, demand_debounce_seconds=0,
    )
    await runner.trigger("scheduled")
    while runner._active:
        await asyncio.sleep(0.01)
    assert lc.events.count("preload") == 1, f"one run, not a stream: {lc.events}"


async def test_a_trigger_storm_cannot_chain_without_bound():
    lc = FakeLifecycle()

    async def drain(limit):
        lc.events.append("drain")
        # Keep asking for another pass, as a flood of wakes would.
        runner._rerun = "demand"
        await asyncio.sleep(0.001)
        return 1

    runner = BatchRunner(
        drain=drain, pending=lambda: 5, lifecycle=lc,
        max_posts=10, unload_after=True, demand_debounce_seconds=0,
    )
    await runner.trigger("demand")
    while runner._active:
        await asyncio.sleep(0.01)
    assert lc.events.count("preload") == BatchRunner.MAX_CHAINED_RUNS + 1
