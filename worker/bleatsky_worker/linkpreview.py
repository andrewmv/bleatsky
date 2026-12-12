"""Optional fetching of the page behind a link card.

Off by default, and deliberately so: the card's own title and description come from
Bluesky and cost nothing, whereas fetching the page issues a request to an arbitrary
third-party site from the host's IP address every time a link crosses the timeline.
That is a real disclosure of reading habits, so it is opt-in.

When it is on, the fetch is deliberately timid — https only, no redirects to other
hosts, a hard byte cap, and a plain-text excerpt rather than the whole document.
"""

from __future__ import annotations

import logging
import re
from html.parser import HTMLParser
from urllib.parse import urlparse

import httpx

log = logging.getLogger(__name__)

MAX_BYTES = 512 * 1024
MAX_EXCERPT_CHARS = 1200
SKIP_TAGS = {"script", "style", "noscript", "svg", "head", "nav", "footer"}

# RFC1918 and friends: a link card must never become a probe of the LAN the worker
# is sitting on.
_PRIVATE = re.compile(
    r"^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|::1$|localhost$)",
    re.IGNORECASE,
)


class _TextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.chunks: list[str] = []
        self._skip_depth = 0

    def handle_starttag(self, tag: str, attrs) -> None:
        if tag in SKIP_TAGS:
            self._skip_depth += 1

    def handle_endtag(self, tag: str) -> None:
        if tag in SKIP_TAGS and self._skip_depth:
            self._skip_depth -= 1

    def handle_data(self, data: str) -> None:
        if self._skip_depth:
            return
        text = data.strip()
        if text:
            self.chunks.append(text)

    @property
    def text(self) -> str:
        return re.sub(r"\s+", " ", " ".join(self.chunks)).strip()


def is_fetchable(url: str) -> bool:
    try:
        parsed = urlparse(url)
    except ValueError:
        return False
    if parsed.scheme != "https" or not parsed.hostname:
        return False
    return not _PRIVATE.match(parsed.hostname)


async def fetch_excerpt(url: str, client: httpx.AsyncClient) -> str | None:
    """Returns a plain-text excerpt of the page, or None if it could not be read."""
    if not is_fetchable(url):
        log.debug("not fetching %s", url)
        return None
    try:
        res = await client.get(
            url,
            headers={"User-Agent": "bleatsky/0.1 (personal feed filter)"},
            follow_redirects=False,
        )
        res.raise_for_status()
        if "html" not in res.headers.get("content-type", ""):
            return None
        raw = res.content[:MAX_BYTES].decode(res.encoding or "utf-8", errors="replace")
    except Exception as exc:  # noqa: BLE001 - a dead link must not fail the post
        log.debug("link fetch failed for %s: %s", url, exc)
        return None

    parser = _TextExtractor()
    try:
        parser.feed(raw)
    except Exception:  # noqa: BLE001 - malformed HTML is common and not our problem
        return None
    text = parser.text
    return text[:MAX_EXCERPT_CHARS] or None
