#!/usr/bin/env bash
# End-to-end check of the whole pipeline without a GPU or a Bluesky account.
#
# Seeds posts into the database, runs the real service and the real worker against
# a stub model (scripts/fake_llm.py, which hides anything containing "VOTE"), then
# asserts on what the feed skeleton would serve.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
DB="$WORK/bleatsky.db"
LLM_PORT=3902
WORKER_PORT=3901
SVC_PORT=3400
PIDS=()

cleanup() {
  for pid in "${PIDS[@]:-}"; do kill "$pid" 2>/dev/null; done
  wait 2>/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "  ok — $*"; }

export FEEDGEN_HOSTNAME=bleatsky.test
export BLEATSKY_OWNER_DID=did:plc:testowner
export BLEATSKY_DB_PATH="$DB"
export BLEATSKY_SCHEMA_PATH="$ROOT/schema"
export INGEST_ENABLED=0
export FEEDGEN_PORT=$SVC_PORT
export WORKER_BASE_URL="http://127.0.0.1:$WORKER_PORT"
export WORKER_PORT
export LLM_BASE_URL="http://127.0.0.1:$LLM_PORT/v1"
export LLM_MODEL=stub-model
export LLM_API_KEY=stub
export WORKER_BATCH_SIZE=10
export LLM_NATIVE_URL="http://127.0.0.1:$LLM_PORT"
export BATCH_INTERVAL_MINUTES=0.05   # 3s, so the scheduled trigger fires during the test
export BATCH_MAX_POSTS=500
export MODEL_UNLOAD_AFTER_BATCH=1
export DEMAND_WAKE_DEBOUNCE_SECONDS=0
export FEED_GRACE_SECONDS=300
export FEED_WINDOW_HOURS=24
export RECLASSIFY_WINDOW_HOURS=24
export RETENTION_DAYS=0   # pruning is covered by unit tests; keep the fixture stable
export MEDIA_CACHE_DIR="$WORK/media"
export VISION_MODE=never   # the stub model cannot see, and cdn.bsky.app is not reachable here

echo "==> starting stub model"
python3 "$ROOT/scripts/fake_llm.py" $LLM_PORT & PIDS+=($!)
curl -s --retry 30 --retry-delay 1 --retry-connrefused -o /dev/null "http://127.0.0.1:$LLM_PORT/v1/models" \
  || fail "stub model did not start"

echo "==> starting service (creates schema, computes criteria version)"
(cd "$ROOT/service" && exec node --import tsx src/index.ts > "$WORK/service.log" 2>&1) & PIDS+=($!)
curl -s --retry 40 --retry-delay 1 --retry-connrefused --retry-all-errors -o /dev/null \
  "http://127.0.0.1:$SVC_PORT/health" || fail "service did not start"

echo "==> adding criteria"
curl -sf -X POST -H 'content-type: application/json' \
  -d '{"question":"Is this post promoting a political candidate?","threshold":0.6}' \
  "http://127.0.0.1:$SVC_PORT/api/criteria" > /dev/null || fail "could not add criterion"

echo "==> seeding posts"
python3 - "$DB" <<'PY'
import sqlite3, sys
from datetime import datetime, timedelta, timezone

conn = sqlite3.connect(sys.argv[1])
now = datetime.now(timezone.utc)

def iso(mins):
    return (now - timedelta(minutes=mins)).isoformat(timespec="milliseconds").replace("+00:00", "Z")

rows = [
    # (id suffix, text, minutes ago, repost uri)
    ("keep1", "a perfectly ordinary post about sourdough", 5, None),
    ("hide1", "VOTE for my candidate on tuesday", 6, None),
    ("keep2", "another harmless post", 7, None),
    ("hide2", "please VOTE, it matters", 8, None),
    ("repost1", "reposted sourdough content", 9, "at://did:plc:r/app.bsky.feed.repost/1"),
    # Outside FEED_WINDOW_HOURS=24: must be classified but never served.
    ("stale1", "a harmless post from two days ago", 60 * 48, None),
]
for suffix, text, mins, repost in rows:
    uri = f"at://did:plc:author/app.bsky.feed.post/{suffix}"
    pid = f"{uri}|{repost or ''}"
    conn.execute(
        "INSERT INTO posts (id, uri, cid, author_did, author_handle, text, repost_uri, "
        "embed_json, raw_json, effective_ts, ingested_at) "
        "VALUES (?,?,?,?,?,?,?,'{}','{}',?,?)",
        (pid, uri, "cid" + suffix, "did:plc:author", "author.bsky.social", text, repost,
         iso(mins), iso(mins)),
    )
conn.commit()
conn.close()
print("  seeded 6 posts")
PY

echo "==> starting worker"
(cd "$ROOT/worker" && exec ./.venv/bin/python -m bleatsky_worker.main > "$WORK/worker.log" 2>&1) & PIDS+=($!)
curl -s --retry 40 --retry-delay 1 --retry-connrefused --retry-all-errors -o /dev/null \
  "http://127.0.0.1:$WORKER_PORT/health" || fail "worker did not start"

echo "==> waiting for the queue to drain"
drained=0
for _ in $(seq 1 60); do
  pending=$(curl -s "http://127.0.0.1:$WORKER_PORT/health" | python3 -c 'import sys,json; print(json.load(sys.stdin)["queue_depth"])' 2>/dev/null)
  if [ "$pending" = "0" ]; then drained=1; break; fi
  curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$WORKER_PORT/health"
done
[ "$drained" = "1" ] || fail "queue never drained (worker log: $(tail -5 "$WORK/worker.log"))"
pass "all 6 posts classified"

echo "==> checking the model was loaded and unloaded around the run"
curl -s "http://127.0.0.1:$LLM_PORT/calls" > "$WORK/lifecycle.json"
python3 - "$WORK/lifecycle.json" <<'PY' || exit 1
import json, sys
events = json.load(open(sys.argv[1]))["lifecycle"]
def check(cond, msg):
    print(("  ok — " if cond else "  FAIL — ") + msg)
    if not cond:
        print(f"      events: {events}")
        sys.exit(1)

check("classify-while-unloaded" not in events,
      "every classification happened with the model loaded")
check(events and events[0] == "preload", "the run began by loading the model")
check(events[-1] == "unload", "the run ended by freeing the VRAM")
check(events.count("preload") == events.count("unload"),
      f"loads and unloads are balanced ({events.count('preload')} each)")
PY

echo "==> checking an idle run does not touch the GPU"
BEFORE=$(curl -s "http://127.0.0.1:$LLM_PORT/calls" | python3 -c 'import sys,json; print(len(json.load(sys.stdin)["lifecycle"]))')
curl -sf -X POST "http://127.0.0.1:$WORKER_PORT/wake?source=manual" > /dev/null
sleep 4
AFTER=$(curl -s "http://127.0.0.1:$LLM_PORT/calls" | python3 -c 'import sys,json; print(len(json.load(sys.stdin)["lifecycle"]))')
[ "$BEFORE" = "$AFTER" ] || fail "an empty queue still loaded the model ($BEFORE -> $AFTER events)"
pass "an empty queue leaves the model unloaded entirely"

echo "==> checking what the feed would serve"
(cd "$ROOT/service" && npx tsx scripts/dumpSkeleton.ts 50) > "$WORK/skeleton.json" \
  || fail "could not read the skeleton: $(cat "$WORK/skeleton.json")"
python3 - "$WORK/skeleton.json" <<'PY' || exit 1
import json, sys
skeleton = json.load(open(sys.argv[1]))
uris = [item["post"] for item in skeleton["feed"]]

def check(cond, msg):
    print(("  ok — " if cond else "  FAIL — ") + msg)
    if not cond:
        sys.exit(1)

check(all("hide" not in u for u in uris), "posts matching the criterion are absent")
check(sum("keep" in u for u in uris) == 2, "non-matching posts are present")
check(all("stale1" not in u for u in uris), "a post outside the feed window is not served")
check(any("repost1" in u for u in uris), "the repost is present")

repost = next(i for i in skeleton["feed"] if "repost1" in i["post"])
check(
    repost.get("reason", {}).get("$type") == "app.bsky.feed.defs#skeletonReasonRepost",
    "repost attribution survives the filter",
)
# Seeded 5, 7 and 9 minutes ago respectively: the feed must be newest first.
expected = [
    "at://did:plc:author/app.bsky.feed.post/keep1",
    "at://did:plc:author/app.bsky.feed.post/keep2",
    "at://did:plc:author/app.bsky.feed.post/repost1",
]
check(uris == expected, f"newest-first ordering preserved (got {uris})")
PY

echo "==> checking the decision log explains itself"
curl -s "http://127.0.0.1:$SVC_PORT/api/decisions?filter=hidden" > "$WORK/decisions.json"
python3 - "$WORK/decisions.json" <<'PY' || exit 1
import json, sys
decisions = json.load(open(sys.argv[1]))["decisions"]
assert len(decisions) == 2, f"expected 2 hidden, got {len(decisions)}"
reasons = [list(d["perCriterion"].values())[0] for d in decisions]
assert all(r["hit"] for r in reasons), "hidden posts should record a hit"
assert all("VOTE" in r["reason"] for r in reasons), f"reason not recorded: {reasons}"
print("  ok — every hidden post records which question caught it, and why")
PY

echo "==> checking verdicts are cached, not recomputed"
before=$(curl -s "http://127.0.0.1:$LLM_PORT/calls" | python3 -c 'import sys,json; print(json.load(sys.stdin)["n"])')
curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$WORKER_PORT/health"
after=$(curl -s "http://127.0.0.1:$LLM_PORT/calls" | python3 -c 'import sys,json; print(json.load(sys.stdin)["n"])')
[ "$before" = "$after" ] || fail "worker re-classified already-judged posts ($before -> $after)"
pass "the worker leaves classified posts alone"

echo "==> checking a criteria edit invalidates and re-queues"
CID=$(curl -s "http://127.0.0.1:$SVC_PORT/api/criteria" | python3 -c 'import sys,json; print(json.load(sys.stdin)["criteria"][0]["id"])')
curl -sf -X PATCH -H 'content-type: application/json' -d '{"threshold":0.99}' \
  "http://127.0.0.1:$SVC_PORT/api/criteria/$CID" > /dev/null || fail "edit failed"
REQUEUED=$(curl -sf -X POST "http://127.0.0.1:$SVC_PORT/api/requeue?scope=stale" | python3 -c 'import sys,json; print(json.load(sys.stdin)["requeued"])')
# stale1 is outside RECLASSIFY_WINDOW_HOURS, so it keeps its old verdict.
[ "$REQUEUED" = "5" ] || fail "expected 5 posts requeued (not the 48h-old one), got $REQUEUED"
pass "a criteria edit re-queues only posts inside the re-classification window"

for _ in $(seq 1 60); do
  pending=$(curl -s "http://127.0.0.1:$WORKER_PORT/health" | python3 -c 'import sys,json; print(json.load(sys.stdin)["queue_depth"])' 2>/dev/null)
  [ "$pending" = "0" ] && break
done

echo "==> checking the raised threshold now lets the posts through"
(cd "$ROOT/service" && npx tsx scripts/dumpSkeleton.ts 50) > "$WORK/skeleton2.json" \
  || fail "could not read the skeleton"
python3 - "$WORK/skeleton2.json" <<'PY' || exit 1
import json, sys
uris = [i["post"] for i in json.load(open(sys.argv[1]))["feed"]]
# The stub answers with confidence 0.95, which no longer clears a 0.99 threshold.
assert len(uris) == 5, f"expected all 5 posts shown, got {len(uris)}"
print("  ok — raising the threshold above the model's confidence unhides the posts")
PY

echo
echo "PASS — pipeline verified end to end"
