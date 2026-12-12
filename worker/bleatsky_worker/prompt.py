"""Turns a post plus the criteria set into one LLM request.

Two rules were tried here and removed: one telling the model to answer each
question independently, and one forbidding it from resolving a dangling pronoun to
the subject of the question. Both targeted referent speculation, and measured
against the default model each cost roughly 40% of an inferential criterion's
sensitivity (one such question went from 10/14 to 6/14) while adding nothing
the thread context in `render_post` had not already fixed alone. Any blanket
instruction against inference pushes the model toward literalism, which is the
opposite of what a filter judging posts by their gist needs.

Every enabled criterion is answered in a *single* call rather than one call per
criterion. Two reasons: the post and its images are tokenised once instead of N
times, which is most of the cost on a single consumer GPU; and the model sees all
the questions together, which keeps its answers mutually consistent instead of
drifting between independent invocations.
"""

from __future__ import annotations

from typing import Any

from .db import Criterion, Post

SYSTEM_PROMPT = """\
You are a content filter for one person's private social media feed. You answer \
yes/no questions about a post so it can be hidden or shown.

Rules:
- Judge only what the post itself says or shows. Do not speculate about the \
author's wider views, and do not infer intent that is not present.
- A post that merely mentions or reports on a topic is NOT the same as a post that \
promotes, solicits, or expresses an opinion about it. Read each question precisely \
and answer the question that was actually asked.
- Quoted posts, images, and linked article headlines are part of the post. A user \
who quotes something approvingly is expressing that view; a user who quotes it to \
criticise it is not.
- Satire and jokes still count if they promote the thing in question.
- Set `confidence` to how sure you are of your yes/no answer, from 0.0 to 1.0. Use \
low confidence when the post is short, ambiguous, or lacks context.
- Keep `reason` to one short sentence. It is shown to the user to help them tune \
their filters, so quote or point at the specific part of the post that decided it.

Answer every question you are given, once each, using the exact question id.\
"""


def response_schema(criteria: list[Criterion]) -> dict[str, Any]:
    """JSON schema forcing one well-formed answer per criterion.

    Structured output is what makes the per-criterion reasons displayable in the
    decision log and the confidence thresholds meaningful; free-text output would
    have to be re-parsed and would fail unpredictably.
    """
    return {
        "type": "object",
        "properties": {
            "results": {
                "type": "array",
                "minItems": len(criteria),
                "maxItems": len(criteria),
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string", "enum": [c.id for c in criteria]},
                        "match": {"type": "boolean"},
                        "confidence": {"type": "number", "minimum": 0, "maximum": 1},
                        "reason": {"type": "string"},
                    },
                    "required": ["id", "match", "confidence", "reason"],
                    "additionalProperties": False,
                },
            }
        },
        "required": ["results"],
        "additionalProperties": False,
    }


def render_post(post: Post) -> str:
    """Flattens a post into the text block the model reads.

    Alt text and link-card metadata go in even when the images themselves are also
    attached: they are the author's own description of the media, and they carry
    signal the pixels sometimes do not.
    """
    lines: list[str] = []
    handle = post.author_handle or post.author_did
    lines.append(f"Author: @{handle}")
    lines.append(f"Post text: {post.text.strip() or '(no text)'}")

    embed = post.embed
    images = list(embed.get("images") or [])
    if images:
        described = [img.get("alt", "").strip() for img in images]
        lines.append(f"Attached images: {len(images)}")
        for i, alt in enumerate(described, 1):
            lines.append(f"  image {i} alt text: {alt or '(none provided)'}")

    video = embed.get("video") or {}
    if video:
        lines.append(f"Attached video. Alt text: {video.get('alt') or '(none provided)'}")

    external = embed.get("external") or {}
    if external:
        lines.append("Linked article card:")
        lines.append(f"  url: {external.get('uri', '')}")
        lines.append(f"  headline: {external.get('title') or '(none)'}")
        lines.append(f"  summary: {external.get('description') or '(none)'}")
        page = external.get("page_text")
        if page:
            lines.append(f"  page excerpt: {page}")

    reply = post.reply or {}
    if reply:
        # Replies are the case the model most often gets wrong: a short reply with a
        # dangling pronoun has no antecedent on its own, and the model will bind it
        # to whatever entity is most salient - which is usually the subject of the
        # question being asked. The scoping sentence matters as much as the context
        # itself, or the parent's topic bleeds into the verdict on the reply.
        lines.append("")
        lines.append(
            "This post is a REPLY. The earlier posts below are given ONLY so you can "
            "tell what its words refer to. Judge the reply itself, not the posts it "
            "is replying to."
        )
        root = reply.get("root") or {}
        if root.get("text") or root.get("handle"):
            lines.append(
                f'  thread started by @{root.get("handle") or "unknown"}: '
                f'"{root.get("text") or "(no text)"}"'
                + (" [image attached]" if root.get("has_images") else "")
            )
        parent = reply.get("parent") or {}
        if parent.get("text") or parent.get("handle"):
            lines.append(
                f'  replying to @{parent.get("handle") or "unknown"}: '
                f'"{parent.get("text") or "(no text)"}"'
                + (" [image attached]" if parent.get("has_images") else "")
            )
        lines.append("")

    quoted = embed.get("quoted") or {}
    if quoted:
        q_handle = quoted.get("authorHandle") or "unknown"
        lines.append(f"This post quotes a post by @{q_handle}:")
        lines.append(f"  quoted text: {quoted.get('text', '').strip() or '(no text)'}")
        q_images = list(quoted.get("images") or [])
        for i, img in enumerate(q_images, 1):
            lines.append(
                f"  quoted image {i} alt text: {img.get('alt', '').strip() or '(none provided)'}"
            )
        q_external = quoted.get("external") or {}
        if q_external:
            lines.append(f"  quoted link headline: {q_external.get('title') or '(none)'}")

    return "\n".join(lines)


def render_questions(criteria: list[Criterion]) -> str:
    lines = ["Answer each of these questions about the post above:"]
    for c in criteria:
        lines.append(f'- id "{c.id}": {c.question.strip()}')
    return "\n".join(lines)


def build_messages(
    post: Post, criteria: list[Criterion], images: list[str] | None = None
) -> list[dict[str, Any]]:
    """Builds the chat messages. `images` are data: URIs, already resized."""
    content: list[dict[str, Any]] = [
        {"type": "text", "text": f"{render_post(post)}\n\n{render_questions(criteria)}"}
    ]
    for url in images or []:
        content.append({"type": "image_url", "image_url": {"url": url}})

    return [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": content},
    ]
