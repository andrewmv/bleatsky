"""The re-classification window and the media cache sweep."""

from __future__ import annotations

import os
import time
from datetime import datetime, timedelta, timezone

import pytest

from bleatsky_worker import db as dbm
from bleatsky_worker.media import MediaCache

from helpers import add_criterion, insert_post, set_version


def iso(hours_ago: float) -> str:
    t = datetime.now(timezone.utc) - timedelta(hours=hours_ago)
    return t.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def seed_classified(conn, post_id: str, hours_ago: float, version: str = "v1") -> None:
    insert_post(conn, post_id, text="x", effective_ts=iso(hours_ago))
    conn.execute(
        "INSERT INTO verdicts (post_id, criteria_version, hidden, per_criterion_json, "
        "                      model, created_at) VALUES (?, ?, 0, '{}', 'm', ?)",
        (post_id, version, iso(hours_ago)),
    )
    conn.execute("UPDATE posts SET status = 'classified' WHERE id = ?", (post_id,))


def test_requeue_reaches_only_inside_the_window(conn):
    add_criterion(conn, "c1", "q")
    set_version(conn, "v1")
    for pid, age in [("fresh", 1), ("recent", 12), ("old", 48), ("ancient", 24 * 30)]:
        seed_classified(conn, pid, age, version="v_old")

    # The user edits a criterion: version becomes v1, and nothing has a v1 verdict.
    n = dbm.requeue_for_version(conn, "v1", window_hours=24)

    assert n == 2, "only the two posts inside 24h were re-queued"
    pending = {
        r["id"] for r in conn.execute("SELECT id FROM posts WHERE status = 'pending'")
    }
    assert pending == {"fresh", "recent"}


def test_posts_outside_the_window_keep_their_old_verdict(conn):
    add_criterion(conn, "c1", "q")
    set_version(conn, "v1")
    seed_classified(conn, "old", 48, version="v_old")

    dbm.requeue_for_version(conn, "v1", window_hours=24)

    row = conn.execute("SELECT status FROM posts WHERE id = 'old'").fetchone()
    assert row["status"] == "classified", "left alone, not re-queued"
    # The stale verdict is still there for the feed to fall back to.
    assert conn.execute(
        "SELECT COUNT(*) c FROM verdicts WHERE post_id = 'old'"
    ).fetchone()["c"] == 1


def test_an_unbounded_requeue_reaches_everything(conn):
    add_criterion(conn, "c1", "q")
    set_version(conn, "v1")
    for pid, age in [("fresh", 1), ("ancient", 24 * 90)]:
        seed_classified(conn, pid, age, version="v_old")

    assert dbm.requeue_for_version(conn, "v1", window_hours=None) == 2


def test_a_post_already_judged_under_the_current_version_is_not_requeued(conn):
    add_criterion(conn, "c1", "q")
    set_version(conn, "v1")
    seed_classified(conn, "current", 1, version="v1")
    assert dbm.requeue_for_version(conn, "v1", window_hours=24) == 0


def test_the_window_comparison_is_not_string_based(conn):
    """Timestamps are stored ISO-8601 with 'T'; SQLite's datetime() emits a space.

    Comparing those as strings matches every row, which is how an earlier version
    of this reported a 46,000/day ingest rate.
    """
    add_criterion(conn, "c1", "q")
    set_version(conn, "v1")
    seed_classified(conn, "ancient", 24 * 365, version="v_old")
    assert dbm.requeue_for_version(conn, "v1", window_hours=24) == 0, (
        "a year-old post must not fall inside a 24h window"
    )


# ---------------------------------------------------------------------------
# Media cache sweep
# ---------------------------------------------------------------------------


def write_cached(cache: MediaCache, name: str, age_hours: float, size: int = 1024) -> None:
    path = cache.cache_dir / name[:2] / f"{name}.jpg"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"x" * size)
    when = time.time() - age_hours * 3600
    os.utime(path, (when, when))


def test_the_sweep_removes_only_expired_images(tmp_path):
    cache = MediaCache(tmp_path / "media", 768, ttl_hours=24)
    cache.cache_dir.mkdir(parents=True)
    write_cached(cache, "aafresh", 1)
    write_cached(cache, "bbstale", 48)
    write_cached(cache, "ccancient", 24 * 30)

    files, freed = cache.prune()

    assert files == 2
    assert freed == 2048
    assert cache.usage()[0] == 1, "the fresh image survived"


def test_a_ttl_of_zero_disables_the_sweep(tmp_path):
    cache = MediaCache(tmp_path / "media", 768, ttl_hours=0)
    cache.cache_dir.mkdir(parents=True)
    write_cached(cache, "aaancient", 24 * 365)
    assert cache.prune() == (0, 0)
    assert cache.usage()[0] == 1


def test_the_sweep_tidies_empty_shard_directories(tmp_path):
    cache = MediaCache(tmp_path / "media", 768, ttl_hours=1)
    cache.cache_dir.mkdir(parents=True)
    write_cached(cache, "aastale", 48)
    cache.prune()
    assert not (cache.cache_dir / "aa").exists(), "empty shard removed"


def test_the_sweep_is_safe_on_a_cache_that_does_not_exist_yet(tmp_path):
    cache = MediaCache(tmp_path / "never-created", 768, ttl_hours=24)
    assert cache.prune() == (0, 0)
    assert cache.usage() == (0, 0)


def test_usage_reports_what_is_on_disk(tmp_path):
    cache = MediaCache(tmp_path / "media", 768, ttl_hours=24)
    cache.cache_dir.mkdir(parents=True)
    write_cached(cache, "aa1", 1, size=500)
    write_cached(cache, "bb2", 1, size=1500)
    assert cache.usage() == (2, 2000)


# ---------------------------------------------------------------------------
# The /requeue primitive: the caller chooses the horizon.
# ---------------------------------------------------------------------------


def test_an_explicit_window_overrides_the_configured_one(conn):
    """The service passes its feed window through rather than the worker owning it."""
    add_criterion(conn, "c1", "q")
    set_version(conn, "v1")
    for pid, age in [("fresh", 0.5), ("mid", 6), ("old", 20), ("ancient", 48)]:
        seed_classified(conn, pid, age, version="v_old")

    # Configured re-classification window is 1h; the caller asks for 24h.
    assert dbm.requeue_for_version(conn, "v1", window_hours=24) == 3
    pending = {r["id"] for r in conn.execute("SELECT id FROM posts WHERE status = 'pending'")}
    assert pending == {"fresh", "mid", "old"}, "the 48h post is outside even the feed window"


def test_a_one_hour_window_reaches_far_less_than_a_feed_window(conn):
    add_criterion(conn, "c1", "q")
    set_version(conn, "v1")
    for pid, age in [("fresh", 0.5), ("mid", 6), ("old", 20)]:
        seed_classified(conn, pid, age, version="v_old")
    assert dbm.requeue_for_version(conn, "v1", window_hours=1) == 1


def test_a_zero_window_is_treated_as_no_cutoff_by_the_caller(conn):
    # FEED_WINDOW_HOURS=0 means "serve everything"; the service maps that to the
    # unbounded scope rather than passing 0 through as a horizon.
    add_criterion(conn, "c1", "q")
    set_version(conn, "v1")
    seed_classified(conn, "ancient", 24 * 90, version="v_old")
    assert dbm.requeue_for_version(conn, "v1", window_hours=0) == 1, (
        "0 must not mean 'nothing older than now'"
    )
