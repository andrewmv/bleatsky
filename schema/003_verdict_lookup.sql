-- The skeleton now falls back to a post's most recent verdict when there is none
-- under the current criteria version, so that posts outside the re-classification
-- window keep being filtered by their stale verdict instead of reverting to
-- unfiltered. That lookup is on the feed's hot path and needs its own index: the
-- primary key is (post_id, criteria_version), which cannot serve "newest by date".
CREATE INDEX IF NOT EXISTS verdicts_recent_idx ON verdicts (post_id, created_at DESC);
