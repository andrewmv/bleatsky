"""OpenAI-compatible chat client.

Targets the /v1/chat/completions shape rather than Ollama's native API so Ollama,
vLLM and llama.cpp are all a base-url change apart. Structured output goes through
`response_format: json_schema`, which Ollama maps onto its own `format` parameter.
"""

from __future__ import annotations

import json
import logging
from typing import Any

import httpx

log = logging.getLogger(__name__)


class LLMError(RuntimeError):
    """Raised when the model could not be reached or would not produce valid output."""


class ContextOverflowError(LLMError):
    """The request did not fit in the model's context window.

    Distinct from a generic failure because retrying the identical request is
    pointless — it has to be made smaller first. Callers drop images and retry.
    """


def _detail(exc: httpx.HTTPStatusError) -> str:
    """The server's own error text, which is where the useful diagnosis lives."""
    try:
        return exc.response.text[:600]
    except Exception:  # noqa: BLE001
        return "(no response body)"


def _is_context_overflow(detail: str) -> bool:
    lowered = detail.lower()
    return "exceed_context_size" in lowered or "exceeds the available context" in lowered


class LLMClient:
    def __init__(
        self,
        base_url: str,
        api_key: str,
        model: str,
        timeout_seconds: float = 120.0,
        max_retries: int = 3,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.max_retries = max(1, max_retries)
        self._warned_thinking = False
        # `transport` exists so tests can intercept requests without replacing the
        # client and silently dropping its auth header.
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(timeout_seconds),
            headers={"Authorization": f"Bearer {api_key}"},
            **({"transport": transport} if transport is not None else {}),
        )

    async def aclose(self) -> None:
        await self._client.aclose()

    async def health(self) -> dict[str, Any]:
        """Reports reachability and whether the configured model is actually loaded."""
        try:
            res = await self._client.get(f"{self.base_url}/models", timeout=5.0)
            res.raise_for_status()
            body = res.json()
            names = [m.get("id", "") for m in body.get("data", [])]
            return {
                "reachable": True,
                "model": self.model,
                # Tag-insensitive: "qwen3-vl:8b" should match a served "qwen3-vl:8b-instruct".
                "model_available": any(
                    n == self.model or n.startswith(self.model.split(":")[0])
                    for n in names
                ),
                "available_models": names,
            }
        except Exception as exc:  # noqa: BLE001 - health must never raise
            return {"reachable": False, "model": self.model, "error": str(exc)}

    async def complete_json(
        self, messages: list[dict[str, Any]], schema: dict[str, Any]
    ) -> dict[str, Any]:
        """One completion, forced to satisfy `schema`.

        Retries cover both transport failures and the case where a model emits
        syntactically invalid JSON despite the constraint — rare with grammar-based
        decoding, but not impossible, and a single bad response should not park a
        post in `error`.
        """
        payload = {
            "model": self.model,
            "messages": messages,
            "temperature": 0,
            "stream": False,
            "response_format": {
                "type": "json_schema",
                "json_schema": {"name": "verdict", "strict": True, "schema": schema},
            },
        }

        last_error: Exception | None = None
        for attempt in range(1, self.max_retries + 1):
            try:
                res = await self._client.post(
                    f"{self.base_url}/chat/completions", json=payload
                )
                res.raise_for_status()
                body = res.json()
                message = body["choices"][0]["message"]
                self._check_thinking(message)
                content = message["content"]
                return json.loads(content)
            except httpx.HTTPStatusError as exc:
                detail = _detail(exc)
                if _is_context_overflow(detail):
                    # Not retryable as-is: the same request will always be too big.
                    raise ContextOverflowError(detail) from exc
                last_error = f"{exc} :: {detail}"
                log.warning("llm attempt %d/%d failed: %s", attempt, self.max_retries, last_error)
            except (httpx.HTTPError, KeyError, IndexError, json.JSONDecodeError) as exc:
                last_error = exc
                log.warning("llm attempt %d/%d failed: %s", attempt, self.max_retries, exc)

        raise LLMError(f"model call failed after {self.max_retries} attempts: {last_error}")

    def _check_thinking(self, message: dict[str, Any]) -> None:
        """Warns once if the model is a reasoning variant.

        A thinking model emits a long chain-of-thought before the JSON, which costs
        tens of seconds per post and can exhaust the token budget mid-object. It is
        not an error, so it would otherwise show up only as a feed that never keeps
        up. Ollama's `think: false` has no effect over the OpenAI-compatible
        endpoint, so the fix is to switch to an instruct/non-thinking model.
        """
        if self._warned_thinking:
            return
        trace = message.get("reasoning") or message.get("thinking") or ""
        if len(trace) > 200:
            self._warned_thinking = True
            log.warning(
                "model %s is emitting reasoning traces (%d chars on the first call). "
                "This is typically 20-50x slower per post. Switch to a non-thinking "
                "variant, e.g. an -instruct tag.",
                self.model,
                len(trace),
            )
