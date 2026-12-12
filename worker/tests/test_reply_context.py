"""Thread context for replies.

A short reply carries pronouns with no antecedent of their own. Given only the
reply, the model binds them to whatever entity is most salient - which is the
subject of the question being asked. Measured on the default model, one such reply
matched an unrelated criterion 3/3 times without context and 0/3 with it.
"""

from __future__ import annotations

import json

from bleatsky_worker.db import Post, _reply_context
from bleatsky_worker.prompt import SYSTEM_PROMPT, render_post


def raw(**reply) -> str:
    return json.dumps({"post": {"uri": "at://x"}, **({"reply": reply} if reply else {})})


def post_with(reply: dict, text: str = "he is the best") -> Post:
    return Post(id="x", uri="at://x", author_handle="a.bsky.social", author_did="did:plc:a",
                text=text, embed={}, attempts=0, reply=reply)


# -- extraction -------------------------------------------------------------


def test_parent_and_root_are_pulled_out_of_the_stored_post():
    ctx = _reply_context(raw(
        root={"uri": "at://root", "author": {"handle": "op.bsky.social"},
              "record": {"text": "look at this dog in a tiny hat"}},
        parent={"uri": "at://parent", "author": {"handle": "mid.bsky.social"},
                "record": {"text": "what a good boy"},
                "embed": {"$type": "app.bsky.embed.images#view", "images": [{"thumb": "u"}]}},
    ))
    assert ctx["root"]["text"] == "look at this dog in a tiny hat"
    assert ctx["parent"]["text"] == "what a good boy"
    assert ctx["parent"]["has_images"] is True, "an image on the parent is often the referent"


def test_a_direct_reply_to_the_opening_post_is_not_repeated():
    # root == parent; saying it twice adds nothing and spends context.
    ctx = _reply_context(raw(
        root={"uri": "at://same", "author": {"handle": "op"}, "record": {"text": "hello"}},
        parent={"uri": "at://same", "author": {"handle": "op"}, "record": {"text": "hello"}},
    ))
    assert "root" not in ctx
    assert ctx["parent"]["text"] == "hello"


def test_a_top_level_post_has_no_reply_context():
    assert _reply_context(raw()) == {}


def test_a_blocked_or_missing_parent_degrades_quietly():
    # notFound / blocked variants carry no record; the reply still gets classified.
    ctx = _reply_context(raw(
        parent={"uri": "at://gone", "$type": "app.bsky.feed.defs#notFoundPost", "notFound": True},
    ))
    assert ctx == {}


def test_malformed_stored_json_does_not_break_classification():
    assert _reply_context("not json{") == {}
    assert _reply_context(None) == {}
    assert _reply_context('{"reply": "unexpected"}') == {}


# -- rendering --------------------------------------------------------------


def test_the_context_reaches_the_model_with_its_scope_stated():
    rendered = render_post(post_with({
        "root": {"handle": "op", "text": "look at this dog in a tiny hat", "has_images": False},
        "parent": {"handle": "mid", "text": "what a good boy", "has_images": True},
    }))
    assert "look at this dog in a tiny hat" in rendered
    assert "what a good boy" in rendered
    assert "[image attached]" in rendered
    # The scoping sentence is as load-bearing as the context: without it the
    # parent's topic bleeds into the verdict on the reply.
    assert "Judge the reply itself" in rendered


def test_a_top_level_post_renders_no_reply_section():
    rendered = render_post(post_with({}, text="just a post"))
    assert "REPLY" not in rendered


def test_a_parent_with_only_an_image_still_announces_itself():
    rendered = render_post(post_with({
        "parent": {"handle": "artist", "text": "", "has_images": True},
    }))
    assert "(no text)" in rendered and "[image attached]" in rendered


# -- what is deliberately NOT in the prompt --------------------------------


def test_the_prompt_does_not_push_the_model_toward_literalism():
    """Two rules aimed at referent speculation were tried and removed.

    Both cost roughly 40% of an inferential criterion's sensitivity against the
    default model (one went from 10/14 to 6/14) while adding nothing the
    thread context had not already fixed. A filter judging posts by their gist
    depends on the model inferring; blanket instructions against inference break
    that. Pinned so they are not reintroduced on the same reasoning.
    """
    assert "no antecedent" not in SYSTEM_PROMPT
    assert "independently" not in SYSTEM_PROMPT
