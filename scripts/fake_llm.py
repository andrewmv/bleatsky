"""A stand-in OpenAI-compatible server for the integration test.

Hides any post whose text contains "VOTE", so the pipeline can be checked without
a GPU. Also counts requests, so the test can assert the cache actually prevents
re-classification.
"""

from __future__ import annotations

import json
import re
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

CALLS = {"n": 0}

# Mimics Ollama's model residency so the load/unload cycle can be asserted on
# without a GPU. LIFECYCLE records the order of events for the test to check.
STATE = {"loaded": False, "size": 6_000_000_000}
LIFECYCLE: list[str] = []


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # silence per-request logging
        pass

    def _send(self, code: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.endswith("/models"):
            self._send(200, {"data": [{"id": "stub-model"}]})
        elif self.path.endswith("/calls"):
            self._send(200, {**CALLS, "lifecycle": LIFECYCLE})
        elif self.path.endswith("/api/ps"):
            if not STATE["loaded"]:
                self._send(200, {"models": []})
            else:
                self._send(200, {"models": [{
                    "name": "stub-model", "model": "stub-model",
                    "size": STATE["size"], "size_vram": STATE["size"],
                }]})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("content-length", 0))
        payload = json.loads(self.rfile.read(length) or b"{}")

        if self.path.endswith("/api/generate"):
            # keep_alive 0 with no prompt is Ollama's unload; a bare model is a
            # preload. Both are what the worker uses to bracket a run.
            if payload.get("keep_alive") == 0:
                STATE["loaded"] = False
                LIFECYCLE.append("unload")
            else:
                STATE["loaded"] = True
                LIFECYCLE.append("preload")
            self._send(200, {"model": payload.get("model"), "done": True})
            return

        if not STATE["loaded"]:
            # Classifying without loading first would mean the bracketing is broken.
            LIFECYCLE.append("classify-while-unloaded")
        CALLS["n"] += 1

        prompt = ""
        for message in payload.get("messages", []):
            content = message.get("content")
            if isinstance(content, list):
                prompt += " ".join(p.get("text", "") for p in content if p.get("type") == "text")
            elif isinstance(content, str):
                prompt += content

        # The ids the worker asked about are embedded in the schema's enum.
        schema = payload["response_format"]["json_schema"]["schema"]
        ids = schema["properties"]["results"]["items"]["properties"]["id"]["enum"]

        match = "VOTE" in prompt
        saw_image = any(
            p.get("type") == "image_url"
            for m in payload.get("messages", [])
            if isinstance(m.get("content"), list)
            for p in m["content"]
        )
        results = [
            {
                "id": cid,
                "match": match and i == 0,
                "confidence": 0.95 if match else 0.05,
                "reason": ("saw an image; " if saw_image else "") + ("contains VOTE" if match else "nothing matching"),
            }
            for i, cid in enumerate(ids)
        ]
        self._send(200, {"choices": [{"message": {"content": json.dumps({"results": results})}}]})


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 3902
    HTTPServer(("127.0.0.1", port), Handler).serve_forever()
