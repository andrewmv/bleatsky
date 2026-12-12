"""SQLite access for the worker.

The TypeScript service owns `posts`, `criteria` and `overrides`; the worker owns
`verdicts` and the `posts.status` column. Both processes share one file, so WAL and
a generous busy_timeout are what keep the skeleton query readable while the worker
writes. Write volume is a few thousand rows a day — comfortably inside SQLite's
single-writer envelope.
"""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace(
        "+00:00", "Z"
    )


def connect(db_path: Path | str) -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path), timeout=5.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA synchronous = NORMAL")
    return conn


@dataclass(frozen=True)
class Criterion:
    id: str
    question: str
    threshold: float


@dataclass(frozen=True)
class Post:
    id: str
    uri: str
    author_handle: str | None
    author_did: str
    text: str
    embed: dict[str, Any]
    attempts: int
    #: Thread context for a reply: {"root": {...}, "parent": {...}}. Empty for a
    #: top-level post. Present so the model can resolve what a reply refers to.
    reply: dict[str, Any] = field(default_factory=dict)

    @property
    def images(self) -> list[dict[str, Any]]:
        own = list(self.embed.get("images") or [])
        quoted = list((self.embed.get("quoted") or {}).get("images") or [])
        return own + quoted


def _reply_context(raw_json: str | None) -> dict[str, Any]:
    """Pulls the parent and root of a reply out of the stored feedViewPost.

    Read here rather than normalised at ingest like `embed_json` was: the shape is
    trivial (handle, text, whether there is an image) with none of the lexicon
    union-type complexity that made embeds worth normalising, and reading it from
    raw_json means every post already in the database gets thread context without a
    migration or a backfill.
    """
    if not raw_json:
        return {}
    try:
        raw = json.loads(raw_json)
    except json.JSONDecodeError:
        return {}
    reply = raw.get("reply")
    if not isinstance(reply, dict):
        return {}

    out: dict[str, Any] = {}
    for key in ("root", "parent"):
        node = reply.get(key)
        if not isinstance(node, dict):
            continue
        # notFound / blocked / detached variants carry no record to read.
        record = node.get("record")
        if not isinstance(record, dict):
            continue
        author = node.get("author") if isinstance(node.get("author"), dict) else {}
        embed = node.get("embed") if isinstance(node.get("embed"), dict) else {}
        text = record.get("text")
        out[key] = {
            "handle": author.get("handle") or "",
            "text": (text or "").strip() if isinstance(text, str) else "",
            "has_images": bool(embed.get("images"))
            or "images" in str(embed.get("$type", "")),
        }

    # A direct reply to the opening post has root == parent; saying it twice adds
    # nothing and just spends context.
    root_uri = (reply.get("root") or {}).get("uri")
    parent_uri = (reply.get("parent") or {}).get("uri")
    if root_uri and root_uri == parent_uri:
        out.pop("root", None)
    return out


def _post_from_row(row: sqlite3.Row) -> Post:
    try:
        embed = json.loads(row["embed_json"] or "{}")
    except json.JSONDecodeError:
        embed = {}
    reply = _reply_context(row["raw_json"] if "raw_json" in row.keys() else None)
    return Post(
        id=row["id"],
        uri=row["uri"],
        author_handle=row["author_handle"],
        author_did=row["author_did"],
        text=row["text"] or "",
        embed=embed if isinstance(embed, dict) else {},
        attempts=row["attempts"],
        reply=reply,
    )


def criteria_version(conn: sqlite3.Connection) -> str:
    """The version the service computed. Deliberately not recomputed here.

    Hashing the criteria set in two languages would be two chances to disagree, and
    a disagreement would silently mean every verdict misses its cache. The service
    writes the value; the worker reads it.
    """
    row = conn.execute("SELECT value FROM meta WHERE key = 'criteria_version'").fetchone()
    return row["value"] if row else ""


def load_criteria(conn: sqlite3.Connection) -> list[Criterion]:
    rows = conn.execute(
        "SELECT id, question, threshold FROM criteria WHERE enabled = 1 "
        "ORDER BY sort_order ASC, id ASC"
    ).fetchall()
    return [Criterion(r["id"], r["question"], r["threshold"]) for r in rows]


def claim_pending(conn: sqlite3.Connection, limit: int, max_attempts: int) -> list[Post]:
    """Take the newest unclassified posts.

    Newest first, not oldest: a fresh timeline is what the user is looking at, and a
    backlog that drains in the other order would leave the top of the feed held back
    behind hours of history.
    """
    rows = conn.execute(
        "SELECT id, uri, author_handle, author_did, text, embed_json, attempts, raw_json "
        "  FROM posts "
        " WHERE status = 'pending' AND attempts < ? "
        " ORDER BY effective_ts DESC "
        " LIMIT ?",
        (max_attempts, limit),
    ).fetchall()
    return [_post_from_row(r) for r in rows]


def get_post(conn: sqlite3.Connection, post_id: str) -> Post | None:
    row = conn.execute(
        "SELECT id, uri, author_handle, author_did, text, embed_json, attempts, raw_json "
        "  FROM posts WHERE id = ?",
        (post_id,),
    ).fetchone()
    return _post_from_row(row) if row else None


def record_verdict(
    conn: sqlite3.Connection,
    *,
    post_id: str,
    version: str,
    hidden: bool,
    per_criterion: dict[str, Any],
    model: str,
    used_vision: bool,
    latency_ms: int,
    note: str | None = None,
) -> None:
    with conn:
        conn.execute(
            "INSERT INTO verdicts (post_id, criteria_version, hidden, per_criterion_json, "
            "                      model, used_vision, latency_ms, created_at, note) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(post_id, criteria_version) DO UPDATE SET "
            "  hidden = excluded.hidden, "
            "  per_criterion_json = excluded.per_criterion_json, "
            "  model = excluded.model, "
            "  used_vision = excluded.used_vision, "
            "  latency_ms = excluded.latency_ms, "
            "  created_at = excluded.created_at, "
            "  note = excluded.note",
            (
                post_id,
                version,
                int(hidden),
                json.dumps(per_criterion),
                model,
                int(used_vision),
                latency_ms,
                now_iso(),
                note,
            ),
        )
        conn.execute(
            "UPDATE posts SET status = 'classified', last_error = NULL WHERE id = ?",
            (post_id,),
        )


def record_failure(
    conn: sqlite3.Connection, post_id: str, error: str, max_attempts: int
) -> None:
    """Bump the attempt count, and give up once it is exhausted.

    A post parked in `error` still reaches the feed: the skeleton's fail-open branch
    treats unclassified and unclassifiable alike, so a post the model chokes on is
    shown rather than silently swallowed.
    """
    with conn:
        conn.execute(
            "UPDATE posts SET attempts = attempts + 1, last_error = ?, "
            "  status = CASE WHEN attempts + 1 >= ? THEN 'error' ELSE 'pending' END "
            "WHERE id = ?",
            (error[:500], max_attempts, post_id),
        )


def reset_errors(conn: sqlite3.Connection) -> int:
    """Requeue everything that previously failed. Used after fixing config or model."""
    with conn:
        cur = conn.execute(
            "UPDATE posts SET status = 'pending', attempts = 0, last_error = NULL "
            "WHERE status = 'error'"
        )
    return cur.rowcount


def pending_count(conn: sqlite3.Connection, max_attempts: int) -> int:
    row = conn.execute(
        "SELECT COUNT(*) AS n FROM posts WHERE status = 'pending' AND attempts < ?",
        (max_attempts,),
    ).fetchone()
    return int(row["n"])


def requeue_for_version(
    conn: sqlite3.Connection, version: str, window_hours: float | None = None
) -> int:
    """Mark posts lacking a verdict under `version` as pending again.

    Editing criteria changes the version, which invalidates cached verdicts by
    construction. This is the explicit, user-triggered backfill of that gap — never
    automatic, because a criteria edit would otherwise stampede the GPU with the
    whole history at once.

    `window_hours` bounds how far back that reaches. Posts older than it keep their
    existing verdict, and the feed falls back to it, so they stay filtered by the
    criteria as they stood when they were judged rather than reverting to
    unfiltered. Pass None for no bound.

    julianday() is used on both sides of the comparison deliberately: datetime()
    renders a space separator while timestamps are stored ISO-8601 with 'T', and
    comparing those as strings silently matches every row.
    """
    sql = (
        "UPDATE posts SET status = 'pending', attempts = 0, last_error = NULL "
        " WHERE id NOT IN (SELECT post_id FROM verdicts WHERE criteria_version = ?)"
    )
    params: list[object] = [version]
    if window_hours is not None and window_hours > 0:
        sql += " AND julianday(effective_ts) >= julianday('now') - ?"
        params.append(window_hours / 24.0)
    with conn:
        cur = conn.execute(sql, params)
    return cur.rowcount


def stats(conn: sqlite3.Connection, version: str) -> dict[str, Any]:
    row = conn.execute(
        "SELECT "
        "  (SELECT COUNT(*) FROM posts) AS posts, "
        "  (SELECT COUNT(*) FROM posts WHERE status = 'pending') AS pending, "
        "  (SELECT COUNT(*) FROM posts WHERE status = 'error') AS errored, "
        "  (SELECT COUNT(*) FROM verdicts WHERE criteria_version = ?) AS judged, "
        "  (SELECT COUNT(*) FROM verdicts WHERE criteria_version = ? AND hidden = 1) AS hidden, "
        "  (SELECT COUNT(*) FROM verdicts WHERE criteria_version = ? "
        "     AND note = 'context_overflow_pass') AS overflow_passed",
        (version, version, version),
    ).fetchone()
    return dict(row)


def iter_rows(rows: Iterable[sqlite3.Row]) -> list[dict[str, Any]]:
    return [dict(r) for r in rows]
