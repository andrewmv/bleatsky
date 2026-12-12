"""Fetches and prepares post media for the vision model.

Everything here comes from Bluesky's CDN: the hydrated timeline view rewrites both
image thumbnails and link-card thumbnails to cdn.bsky.app URLs, so the worker never
touches a third-party host. The host allowlist keeps it that way — without it, a
crafted embed could point this fetcher at an arbitrary internal address.
"""

from __future__ import annotations

import base64
import hashlib
import io
import logging
import time
from pathlib import Path
from urllib.parse import urlparse

import httpx
from PIL import Image

log = logging.getLogger(__name__)

ALLOWED_HOSTS = {"cdn.bsky.app", "cdn.bsky.social", "av-cdn.bsky.app"}

MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024


def is_allowed(url: str) -> bool:
    try:
        parsed = urlparse(url)
    except ValueError:
        return False
    return parsed.scheme == "https" and parsed.hostname in ALLOWED_HOSTS


def _cache_path(cache_dir: Path, url: str, max_edge: int) -> Path:
    digest = hashlib.sha256(f"{url}@{max_edge}".encode()).hexdigest()
    return cache_dir / digest[:2] / f"{digest}.jpg"


def _to_jpeg(raw: bytes, max_edge: int) -> bytes:
    """Downscales and flattens to JPEG.

    Shrinking before the model sees it is the single biggest lever on classification
    latency: a 2000px timeline image costs many times the vision tokens of a 768px
    one and adds nothing to a yes/no judgement about its content.
    """
    with Image.open(io.BytesIO(raw)) as img:
        img = img.convert("RGB")
        if max(img.size) > max_edge:
            img.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
        out = io.BytesIO()
        img.save(out, format="JPEG", quality=85, optimize=True)
        return out.getvalue()


class MediaCache:
    """Disk-backed image cache, keyed by URL (which embeds the blob CID).

    At observed volume this is the largest single consumer of disk in the system —
    ~84 MB/day, roughly five times the database — so it is swept rather than left
    to grow. A cached image is only ever read while classifying, so the cache never
    needs to outlive the window in which a post can still be re-classified; an
    image evicted early is simply re-fetched from the CDN.
    """

    def __init__(
        self,
        cache_dir: Path,
        max_edge: int,
        client: httpx.AsyncClient | None = None,
        ttl_hours: float = 24.0,
    ):
        self.cache_dir = cache_dir
        self.max_edge = max_edge
        self.ttl_hours = ttl_hours
        self._client = client or httpx.AsyncClient(
            timeout=httpx.Timeout(20.0), follow_redirects=False
        )
        self._owns_client = client is None

    async def aclose(self) -> None:
        if self._owns_client:
            await self._client.aclose()

    async def data_uri(self, url: str) -> str | None:
        """Returns a `data:image/jpeg;base64,...` URI, or None if unusable."""
        if not is_allowed(url):
            log.warning("refusing to fetch media from disallowed host: %s", url)
            return None

        path = _cache_path(self.cache_dir, url, self.max_edge)
        if path.exists():
            return _encode(path.read_bytes())

        try:
            res = await self._client.get(url)
            res.raise_for_status()
            raw = res.content
            if len(raw) > MAX_DOWNLOAD_BYTES:
                log.warning("media too large (%d bytes): %s", len(raw), url)
                return None
            jpeg = _to_jpeg(raw, self.max_edge)
        except Exception as exc:  # noqa: BLE001 - a bad image must not fail the post
            log.warning("media fetch failed for %s: %s", url, exc)
            return None

        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(jpeg)
        return _encode(jpeg)


    def prune(self, now: float | None = None) -> tuple[int, int]:
        """Deletes cached images older than the TTL. Returns (files, bytes) removed.

        Modification time is the right clock here: `data_uri` rewrites nothing on a
        hit, so mtime is when the image was fetched, and an image fetched once is
        not read again unless its post is re-classified.
        """
        if self.ttl_hours <= 0 or not self.cache_dir.exists():
            return (0, 0)
        cutoff = (now if now is not None else time.time()) - self.ttl_hours * 3600
        files = removed_bytes = 0
        for path in self.cache_dir.rglob("*.jpg"):
            try:
                stat = path.stat()
                if stat.st_mtime < cutoff:
                    size = stat.st_size
                    path.unlink()
                    files += 1
                    removed_bytes += size
            except OSError:  # raced with another sweep, or vanished
                continue
        # Leave no empty shard directories behind.
        for shard in self.cache_dir.iterdir() if self.cache_dir.exists() else []:
            if shard.is_dir():
                try:
                    shard.rmdir()
                except OSError:
                    pass  # not empty, which is the common case
        if files:
            log.info("media cache: pruned %d file(s), %.1f MB", files, removed_bytes / 1e6)
        return (files, removed_bytes)

    def usage(self) -> tuple[int, int]:
        """Current (file count, bytes) on disk, for the status display."""
        if not self.cache_dir.exists():
            return (0, 0)
        files = list(self.cache_dir.rglob("*.jpg"))
        total = 0
        for p in files:
            try:
                total += p.stat().st_size
            except OSError:
                continue
        return (len(files), total)

def _encode(jpeg: bytes) -> str:
    return f"data:image/jpeg;base64,{base64.b64encode(jpeg).decode('ascii')}"


def collect_image_urls(embed: dict, max_images: int) -> list[str]:
    """Picks the images worth sending, in the order a reader would meet them.

    The post's own images come first, then a quoted post's, then the link-card
    thumbnail last — it is the weakest signal of the three and is the first thing
    dropped when the budget runs out.
    """
    urls: list[str] = []

    for img in embed.get("images") or []:
        if url := img.get("url"):
            urls.append(url)

    quoted = embed.get("quoted") or {}
    for img in quoted.get("images") or []:
        if url := img.get("url"):
            urls.append(url)

    video = embed.get("video") or {}
    if thumb := video.get("thumbnail"):
        urls.append(thumb)

    for source in (embed.get("external") or {}, quoted.get("external") or {}):
        if thumb := source.get("thumb"):
            urls.append(thumb)

    # Preserve order while dropping duplicates (the same blob can appear twice).
    seen: set[str] = set()
    deduped = [u for u in urls if not (u in seen or seen.add(u))]
    return deduped[:max_images]

