"""Loading and unloading the model, so it only occupies VRAM while classifying.

Kept separate from `llm.py` on purpose. Classification goes through the
OpenAI-compatible endpoint so Ollama, vLLM and llama.cpp are interchangeable, but
`keep_alive` is ignored there (ollama/ollama#11458) — the same gap that makes
`think: false` a no-op over `/v1`. So the lifecycle cannot ride along on the
classification calls and has to be expressed as explicit native-API calls, which
are by definition provider-specific. Confining them here keeps `llm.py` neutral.

Against a backend with no such endpoint the lifecycle self-disables: classification
still works, VRAM simply stays held, which is how this ran before.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from urllib.parse import urlsplit, urlunsplit

import httpx

log = logging.getLogger(__name__)


def native_url_from(base_url: str) -> str:
    """Derives Ollama's native API root from an OpenAI-compatible base URL.

    `http://host:11434/v1` -> `http://host:11434`. Anything without the `/v1`
    suffix is returned unchanged, so an explicitly configured URL passes through.
    """
    parts = urlsplit(base_url.rstrip("/"))
    path = parts.path
    if path.endswith("/v1"):
        path = path[: -len("/v1")]
    return urlunsplit((parts.scheme, parts.netloc, path, "", "")).rstrip("/")


@dataclass(frozen=True)
class Residency:
    """What `/api/ps` says about where the model actually ended up."""

    loaded: bool
    size: int = 0
    size_vram: int = 0

    @property
    def fully_on_gpu(self) -> bool:
        """False when layers spilled to CPU because something else holds the VRAM.

        This is the failure mode that does not announce itself: Ollama does not
        error when VRAM is short, it silently offloads to CPU and runs an order of
        magnitude slower — occupying the GPU *longer* while producing the same
        verdicts. Comparing the two figures is the only way to notice.
        """
        if not self.loaded or self.size <= 0:
            return False
        return self.size_vram >= self.size

    @property
    def vram_fraction(self) -> float:
        if not self.loaded or self.size <= 0:
            return 0.0
        return min(self.size_vram / self.size, 1.0)


class ModelLifecycle:
    def __init__(
        self,
        native_url: str,
        model: str,
        enabled: bool = True,
        timeout_seconds: float = 120.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.native_url = native_url.rstrip("/")
        self.model = model
        self.enabled = enabled
        self.supported = True  # cleared if the backend has no native API
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(timeout_seconds),
            **({"transport": transport} if transport is not None else {}),
        )

    async def aclose(self) -> None:
        await self._client.aclose()

    def _disable(self, reason: str) -> None:
        if self.supported:
            self.supported = False
            log.warning(
                "model lifecycle unavailable (%s) — the model will stay resident "
                "between runs. Expected against non-Ollama backends.",
                reason,
            )

    async def preload(self) -> bool:
        """Loads the model without generating anything. True if it is ready.

        A bare `{"model": M}` is Ollama's documented way to warm a model; using a
        real completion instead would burn tokens and make the load indistinguishable
        from the first classification in the logs.
        """
        if not (self.enabled and self.supported):
            return True
        try:
            res = await self._client.post(
                f"{self.native_url}/api/generate", json={"model": self.model}
            )
            if res.status_code == 404:
                self._disable("no /api/generate")
                return True
            res.raise_for_status()
            return True
        except httpx.HTTPError as exc:
            log.warning("preload failed: %s", exc)
            return False

    async def unload(self) -> bool:
        """Frees the VRAM immediately. `keep_alive: 0` is the documented unload."""
        if not (self.enabled and self.supported):
            return True
        try:
            res = await self._client.post(
                f"{self.native_url}/api/generate",
                json={"model": self.model, "keep_alive": 0},
            )
            if res.status_code == 404:
                self._disable("no /api/generate")
                return True
            res.raise_for_status()
            return True
        except httpx.HTTPError as exc:
            # Not fatal: Ollama's own keep_alive will expire the model eventually,
            # so a failed unload costs latency for other workloads, not correctness.
            log.warning("unload failed, model may stay resident: %s", exc)
            return False

    async def residency(self) -> Residency:
        """Where the model currently lives, per `/api/ps`."""
        if not (self.enabled and self.supported):
            return Residency(loaded=False)
        try:
            res = await self._client.get(f"{self.native_url}/api/ps", timeout=10.0)
            if res.status_code == 404:
                self._disable("no /api/ps")
                return Residency(loaded=False)
            res.raise_for_status()
            for entry in res.json().get("models", []):
                if entry.get("model") == self.model or entry.get("name") == self.model:
                    return Residency(
                        loaded=True,
                        size=int(entry.get("size", 0)),
                        size_vram=int(entry.get("size_vram", 0)),
                    )
            return Residency(loaded=False)
        except (httpx.HTTPError, ValueError, TypeError) as exc:
            log.debug("residency check failed: %s", exc)
            return Residency(loaded=False)
