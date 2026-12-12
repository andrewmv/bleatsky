"""What the model actually sees. These assertions guard the classifier's inputs:
a silently dropped image or quoted post would degrade filtering invisibly."""

from __future__ import annotations

from bleatsky_worker.classify import wants_vision
from bleatsky_worker.db import Criterion, Post
from bleatsky_worker.media import collect_image_urls, is_allowed
from bleatsky_worker.prompt import build_messages, render_post, response_schema

CRITERIA = [Criterion("c1", "Is this promoting X?", 0.5), Criterion("c2", "Is this a joke?", 0.5)]


def make_post(**kw) -> Post:
    return Post(
        id=kw.get("id", "p1"),
        uri=kw.get("uri", "at://x/y/z"),
        author_handle=kw.get("author_handle", "someone.bsky.social"),
        author_did="did:plc:x",
        text=kw.get("text", ""),
        embed=kw.get("embed", {}),
        attempts=0,
    )


def test_alt_text_reaches_the_model_even_with_the_image_attached():
    rendered = render_post(
        make_post(
            text="look at this",
            embed={"images": [{"url": "https://cdn.bsky.app/i/1", "alt": "a protest sign"}]},
        )
    )
    assert "a protest sign" in rendered
    assert "Attached images: 1" in rendered


def test_link_card_headline_and_summary_reach_the_model():
    rendered = render_post(
        make_post(
            text="thoughts?",
            embed={
                "external": {
                    "uri": "https://news.example/story",
                    "title": "Council votes to ban X",
                    "description": "The measure passed 7-2.",
                }
            },
        )
    )
    assert "Council votes to ban X" in rendered
    assert "The measure passed 7-2." in rendered
    assert "https://news.example/story" in rendered


def test_quoted_post_text_reaches_the_model():
    rendered = render_post(
        make_post(
            text="this",
            embed={
                "quoted": {
                    "uri": "at://q",
                    "authorHandle": "other.bsky.social",
                    "text": "the original claim",
                    "images": [{"url": "https://cdn.bsky.app/i/2", "alt": "a chart"}],
                }
            },
        )
    )
    assert "the original claim" in rendered
    assert "other.bsky.social" in rendered
    assert "a chart" in rendered


def test_an_empty_post_is_marked_rather_than_blank():
    assert "(no text)" in render_post(make_post(text="   "))


def test_schema_pins_one_answer_per_criterion():
    schema = response_schema(CRITERIA)
    items = schema["properties"]["results"]
    assert items["minItems"] == 2 and items["maxItems"] == 2
    assert items["items"]["properties"]["id"]["enum"] == ["c1", "c2"]
    assert items["items"]["required"] == ["id", "match", "confidence", "reason"]


def test_images_are_attached_as_separate_content_parts():
    messages = build_messages(make_post(text="hi"), CRITERIA, ["data:image/jpeg;base64,AAA"])
    parts = messages[1]["content"]
    assert parts[0]["type"] == "text"
    assert parts[1] == {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,AAA"}}


def test_every_question_id_appears_in_the_prompt():
    text = build_messages(make_post(), CRITERIA)[1]["content"][0]["text"]
    assert 'id "c1"' in text and 'id "c2"' in text


class _Cfg:
    def __init__(self, mode: str):
        self.vision_mode = mode
        self.vision_max_images = 4


def test_vision_is_skipped_when_there_is_nothing_to_look_at():
    assert wants_vision(_Cfg("always"), make_post(text="just words")) is False


def test_vision_runs_on_an_image_post():
    post = make_post(embed={"images": [{"url": "https://cdn.bsky.app/i/1", "alt": ""}]})
    assert wants_vision(_Cfg("always"), post) is True
    assert wants_vision(_Cfg("never"), post) is False


def test_when_no_text_mode_skips_images_on_wordy_posts():
    embed = {"images": [{"url": "https://cdn.bsky.app/i/1", "alt": ""}]}
    assert wants_vision(_Cfg("when_no_text"), make_post(text="a" * 100, embed=embed)) is False
    assert wants_vision(_Cfg("when_no_text"), make_post(text="lol", embed=embed)) is True


def test_link_card_thumbnails_alone_are_worth_looking_at():
    post = make_post(text="x", embed={"external": {"uri": "u", "thumb": "https://cdn.bsky.app/c"}})
    assert wants_vision(_Cfg("always"), post) is True


def test_image_ordering_puts_the_post_ahead_of_the_link_card():
    urls = collect_image_urls(
        {
            "images": [{"url": "own"}],
            "quoted": {"images": [{"url": "quoted"}]},
            "external": {"thumb": "card"},
        },
        max_images=10,
    )
    assert urls == ["own", "quoted", "card"]


def test_duplicate_images_are_sent_once():
    urls = collect_image_urls({"images": [{"url": "a"}, {"url": "a"}, {"url": "b"}]}, 10)
    assert urls == ["a", "b"]


def test_the_image_budget_is_respected():
    embed = {"images": [{"url": f"u{i}"} for i in range(10)]}
    assert len(collect_image_urls(embed, 4)) == 4


def test_media_fetching_is_restricted_to_the_bluesky_cdn():
    assert is_allowed("https://cdn.bsky.app/img/feed_thumbnail/plain/did/cid@jpeg")
    # A crafted embed must not be able to aim the fetcher at anything else.
    assert not is_allowed("https://evil.example/payload.png")
    assert not is_allowed("http://cdn.bsky.app/insecure")
    assert not is_allowed("http://127.0.0.1:11434/api/tags")
    assert not is_allowed("file:///etc/passwd")


def test_page_excerpt_reaches_the_model_when_enabled():
    rendered = render_post(
        make_post(
            text="read this",
            embed={
                "external": {
                    "uri": "https://news.example/s",
                    "title": "Headline",
                    "page_text": "The council debated for three hours.",
                }
            },
        )
    )
    assert "The council debated for three hours." in rendered


def test_link_fetching_refuses_private_and_non_https_targets():
    from bleatsky_worker.linkpreview import is_fetchable

    assert is_fetchable("https://news.example/story")
    assert not is_fetchable("http://news.example/story")
    assert not is_fetchable("https://127.0.0.1/admin")
    assert not is_fetchable("https://localhost/admin")
    assert not is_fetchable("https://192.168.1.10:11434/api/tags")
    assert not is_fetchable("https://10.0.0.5/")
    assert not is_fetchable("https://169.254.169.254/latest/meta-data/")
