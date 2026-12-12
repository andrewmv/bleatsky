"""Worker configuration, read from the environment (shared .env with the service)."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

from .lifecycle import native_url_from

load_dotenv()
# The service and worker share one .env at the repo root; running the worker from
# its own directory should still pick it up.
load_dotenv(Path(__file__).resolve().parents[2] / ".env")


def _int(name: str, default: int) -> int:
    raw = os.environ.get(name, "")
    return int(raw) if raw.strip() else default


def _float(name: str, default: float) -> float:
    raw = os.environ.get(name, "")
    return float(raw) if raw.strip() else default


def _bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name, "")
    if not raw.strip():
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class Config:
    db_path: Path
    llm_base_url: str
    llm_api_key: str
    llm_model: str
    llm_timeout_seconds: float
    llm_max_retries: int
    batch_size: int
    max_attempts: int
    #: How often a classification run fires. Between runs the model is unloaded
    #: and the GPU belongs to whatever else needs it.
    batch_interval_minutes: float
    #: Cap on one run, so a long backlog drains over several short occupations
    #: rather than one long one.
    batch_max_posts: int
    unload_after_batch: bool
    #: Ollama's native API, used only for load/unload. Derived from
    #: llm_base_url unless set explicitly.
    llm_native_url: str
    demand_wake_enabled: bool
    demand_wake_debounce_seconds: float
    host: str
    port: int
    # "always" | "when_no_text" | "never"
    vision_mode: str
    vision_max_images: int
    # What to do when a post's images will not fit the model's context:
    #   "pass" - show it unjudged (image-heavy art posts are usually wanted)
    #   "shed" - drop images until it fits and judge on what remains
    vision_overflow_policy: str
    vision_max_edge: int
    media_cache_dir: Path
    #: How far back a criteria edit re-queues posts. Older posts keep the
    #: verdict they already have; the skeleton falls back to it rather than
    #: treating them as unjudged.
    reclassify_window_hours: float
    #: Cached images are only read during classification, so the cache never
    #: needs to outlive the window in which a post can be re-classified.
    media_cache_ttl_hours: float
    fetch_linked_pages: bool

    @property
    def uses_vision(self) -> bool:
        return self.vision_mode != "never"


def load_config() -> Config:
    return Config(
        db_path=Path(os.environ.get("BLEATSKY_DB_PATH", "./data/bleatsky.db")).resolve(),
        llm_base_url=os.environ.get("LLM_BASE_URL", "http://127.0.0.1:11434/v1").rstrip("/"),
        llm_api_key=os.environ.get("LLM_API_KEY", "ollama"),
        llm_model=os.environ.get("LLM_MODEL", "qwen3-vl:8b"),
        llm_timeout_seconds=_float("LLM_TIMEOUT_SECONDS", 120.0),
        llm_max_retries=_int("LLM_MAX_RETRIES", 3),
        batch_size=_int("WORKER_BATCH_SIZE", 8),
        max_attempts=_int("WORKER_MAX_ATTEMPTS", 3),
        batch_interval_minutes=_float("BATCH_INTERVAL_MINUTES", 15.0),
        batch_max_posts=_int("BATCH_MAX_POSTS", 500),
        unload_after_batch=_bool("MODEL_UNLOAD_AFTER_BATCH", True),
        llm_native_url=os.environ.get("LLM_NATIVE_URL", "").strip()
        or native_url_from(os.environ.get("LLM_BASE_URL", "http://127.0.0.1:11434/v1")),
        demand_wake_enabled=_bool("DEMAND_WAKE_ENABLED", True),
        demand_wake_debounce_seconds=_float("DEMAND_WAKE_DEBOUNCE_SECONDS", 300.0),
        host=os.environ.get("WORKER_HOST", "127.0.0.1"),
        port=_int("WORKER_PORT", 3001),
        vision_mode=os.environ.get("VISION_MODE", "always").strip().lower() or "always",
        vision_max_images=_int("VISION_MAX_IMAGES", 4),
        vision_overflow_policy=os.environ.get("VISION_OVERFLOW_POLICY", "pass").strip().lower()
        or "pass",
        vision_max_edge=_int("VISION_MAX_EDGE", 768),
        media_cache_dir=Path(
            os.environ.get("MEDIA_CACHE_DIR", "./data/media-cache")
        ).resolve(),
        reclassify_window_hours=_float("RECLASSIFY_WINDOW_HOURS", 1.0),
        media_cache_ttl_hours=_float("MEDIA_CACHE_TTL_HOURS", 24.0),
        fetch_linked_pages=_bool("FETCH_LINKED_PAGES", False),
    )
