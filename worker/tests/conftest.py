from __future__ import annotations

import sqlite3
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from bleatsky_worker.config import Config  # noqa: E402
from helpers import apply_schema  # noqa: E402


@pytest.fixture
def conn() -> sqlite3.Connection:
    c = sqlite3.connect(":memory:", isolation_level=None)
    c.row_factory = sqlite3.Row
    apply_schema(c)
    yield c
    c.close()


@pytest.fixture
def config(tmp_path: Path) -> Config:
    return Config(
        db_path=tmp_path / "test.db",
        llm_base_url="http://stub",
        llm_api_key="stub",
        llm_model="stub-model",
        llm_timeout_seconds=5.0,
        llm_max_retries=1,
        batch_size=4,
        max_attempts=3,
        batch_interval_minutes=15.0,
        batch_max_posts=500,
        unload_after_batch=True,
        llm_native_url="http://stub",
        demand_wake_enabled=True,
        demand_wake_debounce_seconds=300.0,
        host="127.0.0.1",
        port=0,
        vision_mode="always",
        vision_max_images=4,
        vision_overflow_policy="pass",
        vision_max_edge=768,
        media_cache_dir=tmp_path / "media",
        reclassify_window_hours=24.0,
        media_cache_ttl_hours=24.0,
        fetch_linked_pages=False,
    )
