-- Hiding a post now also hides the posts that point at it: its replies, its quote
-- posts, and any other timeline item carrying the same post. Those lookups happen
-- on the feed's hot path, so they need indexes.
--
-- The quoted uri lives inside embed_json rather than its own column; an expression
-- index over the same json_extract the query uses keeps it a lookup rather than a
-- scan of every post.
CREATE INDEX IF NOT EXISTS posts_reply_parent_idx ON posts (reply_parent_uri)
  WHERE reply_parent_uri IS NOT NULL;

CREATE INDEX IF NOT EXISTS posts_quoted_idx
  ON posts (json_extract(embed_json, '$.quoted.uri'))
  WHERE json_extract(embed_json, '$.quoted.uri') IS NOT NULL;

-- Resolving "is the post this one points at hidden?" walks uri -> verdict.
CREATE INDEX IF NOT EXISTS verdicts_hidden_idx ON verdicts (post_id, criteria_version, hidden);
