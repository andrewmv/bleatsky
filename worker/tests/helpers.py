"""Shared fixtures data helpers. Kept out of conftest so test modules can import it."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCHEMA_DIR = ROOT / "schema"


def apply_schema(conn: sqlite3.Connection) -> None:
    """Applies every migration in order, as the service does on startup.

    Reading the directory rather than naming one file means a new migration is
    picked up by the fixtures automatically, instead of failing every test that
    touches the changed table.
    """
    for path in sorted(SCHEMA_DIR.glob("*.sql")):
        conn.executescript(path.read_text())


def now_iso() -> str:
    from bleatsky_worker.db import now_iso as _n

    return _n()


def insert_post(
    conn: sqlite3.Connection,
    post_id: str,
    *,
    text: str = "",
    embed: dict | None = None,
    effective_ts: str = "2026-08-21T12:00:00.000Z",
    author_did: str = "did:plc:a",
) -> None:
    conn.execute(
        "INSERT INTO posts (id, uri, cid, author_did, author_handle, text, embed_json, "
        "                   raw_json, effective_ts, ingested_at) "
        "VALUES (?, ?, 'cid', ?, 'a.bsky.social', ?, ?, '{}', ?, ?)",
        (
            post_id,
            post_id.split("|")[0],
            author_did,
            text,
            json.dumps(embed or {}),
            effective_ts,
            effective_ts,
        ),
    )


def add_criterion(
    conn: sqlite3.Connection, cid: str, question: str, threshold: float = 0.5
) -> None:
    conn.execute(
        "INSERT INTO criteria (id, question, enabled, threshold, sort_order, "
        "                      created_at, updated_at) "
        "VALUES (?, ?, 1, ?, 0, ?, ?)",
        (cid, question, threshold, now_iso(), now_iso()),
    )


def set_version(conn: sqlite3.Connection, version: str = "v1") -> str:
    conn.execute(
        "INSERT INTO meta (key, value) VALUES ('criteria_version', ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (version,),
    )
    return version
