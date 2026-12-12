"""The wire format we send to Ollama/vLLM, and how we behave when it misbehaves."""

from __future__ import annotations

import json

import httpx
import pytest

from bleatsky_worker.llm import LLMClient, LLMError


def client_with(handler, *, retries: int = 3, model: str = "test-model") -> LLMClient:
    return LLMClient(
        "http://stub/v1",
        "key",
        model,
        timeout_seconds=5,
        max_retries=retries,
        transport=httpx.MockTransport(handler),
    )


def ok_response(payload: dict) -> httpx.Response:
    return httpx.Response(
        200,
        json={"choices": [{"message": {"content": json.dumps(payload)}}]},
    )


async def test_request_carries_the_schema_and_zero_temperature():
    seen: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen.update(json.loads(request.content))
        assert request.url.path.endswith("/chat/completions")
        return ok_response({"results": []})

    llm = client_with(handler)
    schema = {"type": "object", "properties": {"results": {"type": "array"}}}
    await llm.complete_json([{"role": "user", "content": "hi"}], schema)

    assert seen["model"] == "test-model"
    assert seen["temperature"] == 0, "classification must be deterministic run to run"
    assert seen["stream"] is False
    assert seen["response_format"]["type"] == "json_schema"
    assert seen["response_format"]["json_schema"]["schema"] == schema
    assert seen["response_format"]["json_schema"]["strict"] is True


async def test_the_bearer_token_is_sent():
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["authorization"] == "Bearer key"
        return ok_response({"results": []})

    await client_with(handler).complete_json([], {})


async def test_a_transient_failure_is_retried():
    attempts = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        attempts["n"] += 1
        if attempts["n"] < 3:
            return httpx.Response(503, text="model loading")
        return ok_response({"results": [{"id": "c1"}]})

    result = await client_with(handler).complete_json([], {})
    assert attempts["n"] == 3
    assert result["results"][0]["id"] == "c1"


async def test_invalid_json_from_the_model_is_retried_then_raises():
    attempts = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        attempts["n"] += 1
        return httpx.Response(200, json={"choices": [{"message": {"content": "not json{"}}]})

    with pytest.raises(LLMError):
        await client_with(handler, retries=2).complete_json([], {})
    assert attempts["n"] == 2


async def test_persistent_failure_raises_llm_error_not_a_transport_error():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(500, text="boom")

    # The loop catches LLMError specifically to park the post for retry; a raw
    # httpx error escaping here would take a different, noisier path.
    with pytest.raises(LLMError):
        await client_with(handler, retries=2).complete_json([], {})


async def test_health_reports_the_model_as_available_by_family():
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path.endswith("/models")
        return httpx.Response(200, json={"data": [{"id": "qwen3-vl:8b-instruct"}]})

    health = await client_with(handler, model="qwen3-vl:8b").health()
    assert health["reachable"] is True
    assert health["model_available"] is True


async def test_health_reports_unreachable_instead_of_raising():
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused")

    health = await client_with(handler, model="m").health()
    assert health["reachable"] is False
    assert "refused" in health["error"]


async def test_a_thinking_model_is_flagged_once(caplog):
    """A reasoning model is not an error, just ruinously slow — so it must be loud."""
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"choices": [{"message": {
            "content": '{"results": []}',
            "reasoning": "Let me think about this. " * 40,
        }}]})

    llm = client_with(handler)
    with caplog.at_level("WARNING"):
        await llm.complete_json([], {})
        await llm.complete_json([], {})

    warnings = [r for r in caplog.records if "reasoning traces" in r.message]
    assert len(warnings) == 1, "warn once, not once per post"


async def test_a_short_reasoning_field_is_not_flagged():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"choices": [{"message": {
            "content": '{"results": []}', "reasoning": "ok",
        }}]})

    llm = client_with(handler)
    await llm.complete_json([], {})
    assert llm._warned_thinking is False


async def test_context_overflow_is_distinguished_from_a_generic_failure():
    """Retrying an oversized request unchanged is pointless, so it gets its own type."""
    from bleatsky_worker.llm import ContextOverflowError

    attempts = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        attempts["n"] += 1
        return httpx.Response(400, json={"error": {"message": (
            '{"error":{"code":400,"message":"request (4142 tokens) exceeds the '
            'available context size (4096 tokens), try increasing it",'
            '"type":"exceed_context_size_error"}}')}})

    with pytest.raises(ContextOverflowError):
        await client_with(handler, retries=3).complete_json([], {})
    assert attempts["n"] == 1, "an oversized request must not be retried as-is"


async def test_a_server_error_body_survives_into_the_exception():
    """The 400 that started this said nothing useful until we kept the body."""
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(400, text="model 'ghost' not found, try pulling it first")

    with pytest.raises(LLMError, match="not found"):
        await client_with(handler, retries=1).complete_json([], {})
