"""Decides whether a post is hidden, given the criteria and a model."""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field, replace
from typing import Any

import httpx

from .config import Config
from .db import Criterion, Post
from .linkpreview import fetch_excerpt
from .llm import ContextOverflowError, LLMClient
from .media import MediaCache, collect_image_urls
from .prompt import build_messages, response_schema

log = logging.getLogger(__name__)


@dataclass
class Verdict:
    hidden: bool
    per_criterion: dict[str, Any] = field(default_factory=dict)
    model: str = ""
    used_vision: bool = False
    latency_ms: int = 0
    matched: list[str] = field(default_factory=list)
    #: Set when the verdict was reached without a model judgement, so the decision
    #: log can distinguish "the model said no" from "nobody asked the model".
    note: str | None = None


#: Marker for a post shown because its images would not fit the model's context.
CONTEXT_OVERFLOW_PASS = "context_overflow_pass"


def wants_vision(config: Config, post: Post) -> bool:
    if config.vision_mode == "never":
        return False
    if not post.images and not (post.embed.get("external") or {}).get("thumb"):
        if not (post.embed.get("video") or {}).get("thumbnail"):
            return False
    if config.vision_mode == "when_no_text":
        # An image-only post carries all of its meaning in the picture; a post with
        # a paragraph of text usually does not, and skipping the image there is the
        # cheapest way to keep throughput up on a single GPU.
        return len(post.text.strip()) < 40
    return True


def decide(criteria: list[Criterion], results: list[dict[str, Any]]) -> tuple[bool, dict, list[str]]:
    """Applies each criterion's confidence threshold to the model's answers.

    A criterion the model failed to answer is recorded as unanswered and treated as
    *not* matching. Hiding a post because the model went quiet would make an
    unreliable model look like an aggressive filter, which is the harder failure to
    diagnose from the outside.
    """
    by_id = {r.get("id"): r for r in results if isinstance(r, dict)}
    per_criterion: dict[str, Any] = {}
    matched: list[str] = []

    for c in criteria:
        raw = by_id.get(c.id)
        if raw is None:
            per_criterion[c.id] = {
                "question": c.question,
                "match": False,
                "confidence": 0.0,
                "reason": "model did not answer this question",
                "answered": False,
            }
            continue

        try:
            confidence = float(raw.get("confidence", 0.0))
        except (TypeError, ValueError):
            confidence = 0.0
        confidence = min(max(confidence, 0.0), 1.0)
        match = bool(raw.get("match", False))
        hit = match and confidence >= c.threshold

        per_criterion[c.id] = {
            "question": c.question,
            "match": match,
            "confidence": confidence,
            "reason": str(raw.get("reason", ""))[:500],
            "threshold": c.threshold,
            "hit": hit,
            "answered": True,
        }
        if hit:
            matched.append(c.id)

    return bool(matched), per_criterion, matched


def _overflow_pass(criteria: list[Criterion], image_count: int, latency_ms: int) -> Verdict:
    """Shows a post whose images would not fit the model's context.

    A post carrying that much image context is almost always art or photography —
    the kind of thing this feed exists to keep — so the benefit of the doubt goes to
    showing it. The note is what stops this looking like an ordinary allow in the
    decision log.
    """
    return Verdict(
        hidden=False,
        per_criterion={
            c.id: {
                "question": c.question,
                "match": False,
                "confidence": 0.0,
                "reason": f"not evaluated: {image_count} images exceeded the model's context",
                "answered": False,
            }
            for c in criteria
        },
        model="(context overflow)",
        used_vision=False,
        latency_ms=latency_ms,
        note=CONTEXT_OVERFLOW_PASS,
    )


async def _complete_shedding_images(
    llm: LLMClient,
    post: Post,
    criteria: list[Criterion],
    images: list[str],
) -> tuple[dict[str, Any], list[str]]:
    """Drops images one at a time until the request fits. Used by the "shed" policy."""
    attempt_images = list(images)
    while True:
        try:
            body = await llm.complete_json(
                build_messages(post, criteria, attempt_images), response_schema(criteria)
            )
            return body, attempt_images
        except ContextOverflowError:
            if not attempt_images:
                # Nothing left to shed: the text alone does not fit.
                raise
            attempt_images = attempt_images[:-1]
            log.warning(
                "context overflow on %s, retrying with %d image(s)",
                post.uri,
                len(attempt_images),
            )


async def classify_post(
    post: Post,
    criteria: list[Criterion],
    llm: LLMClient,
    config: Config,
    media: MediaCache | None = None,
    http: "httpx.AsyncClient | None" = None,
) -> Verdict:
    """Classifies one post against the whole criteria set in a single model call."""
    if not criteria:
        # No enabled criteria means nothing to filter, and calling the model would
        # burn a GPU second to be told so. The feed is a plain mirror in this state.
        return Verdict(hidden=False, model="(no criteria)", per_criterion={})

    embed = post.embed
    if config.fetch_linked_pages and http is not None:
        external = embed.get("external") or {}
        url = external.get("uri")
        if url and not external.get("page_text"):
            excerpt = await fetch_excerpt(url, http)
            if excerpt:
                # Copy rather than mutate: `post` is shared with the caller, and the
                # excerpt is not worth persisting back into the stored embed.
                embed = {**embed, "external": {**external, "page_text": excerpt}}
                post = replace(post, embed=embed)

    images: list[str] = []
    if media is not None and wants_vision(config, post):
        for url in collect_image_urls(post.embed, config.vision_max_images):
            uri = await media.data_uri(url)
            if uri:
                images.append(uri)

    started = time.monotonic()
    try:
        if config.vision_overflow_policy == "shed":
            body, images = await _complete_shedding_images(llm, post, criteria, images)
        else:
            body = await llm.complete_json(
                build_messages(post, criteria, images), response_schema(criteria)
            )
    except ContextOverflowError:
        # Under the default "pass" policy an oversized post is shown rather than
        # judged on a truncated view of itself.
        latency_ms = int((time.monotonic() - started) * 1000)
        log.info(
            "passing %s unjudged: %d image(s) exceeded the model's context",
            post.uri,
            len(images),
        )
        return _overflow_pass(criteria, len(images), latency_ms)
    latency_ms = int((time.monotonic() - started) * 1000)

    results = body.get("results")
    if not isinstance(results, list):
        results = []

    hidden, per_criterion, matched = decide(criteria, results)
    return Verdict(
        hidden=hidden,
        per_criterion=per_criterion,
        model=llm.model,
        used_vision=bool(images),
        latency_ms=latency_ms,
        matched=matched,
    )
