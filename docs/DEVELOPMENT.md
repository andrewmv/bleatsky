# Development guide

How Bleatsky works, why it is built this way, and how to test it. For installation and
everyday use, see the [README](../README.md).

## Architecture

```
Bluesky AppView ──HTTPS──> reverse proxy ──────> service (:3000)
                                                    │  TypeScript
                                                    │  • getFeedSkeleton
                                                    │  • did:web document
                                                    │  • timeline ingester
                                                    │  • web UI + config API
                                                    ▼
                                              SQLite (WAL)
                                                    ▲
                                                    │  Python
                                                 worker (:3001)
                                                    │  • classifies posts
                                                    │  • /classify test bench
                                                    ▼
                                              Ollama (:11434)
```

Under Docker Compose the service and worker use ports 3300 and 3301 instead.

**The AppView calls us, not the client.** When the owner opens the feed, Bluesky's
servers resolve `did:web:<hostname>` and call `getFeedSkeleton` on it. That is why the
service needs a public HTTPS hostname, and why **no LLM work happens in the request
path**: the skeleton endpoint is a single indexed SQLite query.

**Privacy comes from the JWT, not from obscurity.** The request carries a service-auth
token signed by the *requesting user's* repo key, with `iss` set to their DID. The
service verifies it and compares it against `BLEATSKY_OWNER_DID`; anyone else gets an
empty feed. The `app.bsky.feed.generator` record is public and cannot be hidden, but it
resolves to nothing for everyone but the owner.

**No firehose.** The feed mirrors one person's timeline, so the ingester polls
`app.bsky.feed.getTimeline` with the owner's credentials. Bluesky has already done the
follow-graph work, and the hydrated response carries image thumbnails, alt text and
link-card metadata, so the vision inputs arrive for free.

**It fails open.** An unclassified post is held back, then shown anyway once
`FEED_GRACE_SECONDS` elapses. If the GPU stalls or the model server dies, the feed
degrades to an unfiltered mirror rather than going blank. Posts the model chokes on are
shown, not silently swallowed.

**Both processes share a host.** They share one SQLite file, and SQLite over a network
filesystem is not safe. Splitting them would mean moving to a client/server database.

**Credentials live in one module.** App passwords are deprecated in favour of OAuth.
Ingest credential handling is confined to `service/src/ingest/agent.ts`; the publish and
unpublish scripts sign in separately.

## Layout

```
schema/               SQL migrations, shared by both runtimes, applied by the service
service/              TypeScript: feed endpoint, did:web, ingester, web UI
  src/feed/           the skeleton query, which is the only hot path
  src/auth.ts         the DID gate that makes the feed private
  src/ingest/         timeline polling and embed normalisation
  scripts/            publish and unpublish the feed record, dump the skeleton
  web/                the UI
worker/               Python: classification against a local model
  bleatsky_worker/prompt.py     what the model actually sees
  bleatsky_worker/classify.py   thresholds and the hide/show decision
  bleatsky_worker/runner.py     when classification runs happen
  bleatsky_worker/lifecycle.py  loading and unloading the model
CLAUDE.md             context and rules for AI coding agents
deploy/               example nginx vhost, systemd units, registry compose file
scripts/              integration test and its stub model
```

## Local setup and tests

```bash
cd service && npm ci
```

```bash
cd worker && python3 -m venv .venv && ./.venv/bin/pip install -e ".[dev]"
```

Unit tests for the service (cursor paging, skeleton visibility rules, JWT gate):

```bash
cd service && npm test
```

Unit tests for the worker (thresholds, prompt contents, wire format, scheduling):

```bash
cd worker && ./.venv/bin/python -m pytest
```

End-to-end test, which needs neither a GPU nor a Bluesky account:

```bash
./scripts/integration-test.sh
```

It seeds posts, runs the real service and worker against a stub model, and asserts on
what the feed would actually serve, including that reposts keep their attribution,
verdicts are cached, and editing a criterion invalidates them.

### Testing a live endpoint

To call a deployed feed with real auth, mint a service token as yourself, where
`$ACCESS` is an access token from `com.atproto.server.createSession`:

```bash
JWT=$(curl -s -H "Authorization: Bearer $ACCESS" \
  "https://bsky.social/xrpc/com.atproto.server.getServiceAuth?aud=did:web:bleatsky.example.com&lxm=app.bsky.feed.getFeedSkeleton" \
  | python3 -c 'import sys,json; print(json.load(sys.stdin)["token"])')

curl -s -H "Authorization: Bearer $JWT" \
  "https://bleatsky.example.com/xrpc/app.bsky.feed.getFeedSkeleton?feed=at://<your-did>/app.bsky.feed.generator/bleatsky&limit=5"
```

A token from any other account against the same endpoint must return `{"feed":[]}`.

### Deploying prebuilt images

Set `BLEATSKY_IMAGE_PREFIX` (e.g. `registry.example.com/bleatsky`) in `.env`, build and
push with the main compose file, then use `deploy/docker-compose.registry.yml` on the
target host.

## Deciding what to show

`service/src/feed/skeleton.ts` applies these rules in order:

1. a post-level override
2. an author-level override
3. inheritance: the post this one points at is hidden
4. the verdict under the current criteria version
5. the post's most recent verdict from any version
6. fail-open: an unclassified post appears once the grace period has elapsed

### Hiding a conversation, not just a post

When a post is hidden, the posts that point at it are hidden too:

- its **replies**
- the posts that **quote** it
- any other timeline item carrying the **same post**: an original and its repost are
  separate rows judged independently, and could otherwise get contradictory verdicts

A reply or quote is judged on its own words, and those are often innocuous when the
conversation is not. *"Couldn't have said it better myself"* promotes nothing; the post
it quotes might. The model is right about the quote in isolation and still gives the
wrong answer for the feed.

Inheritance only ever hides. Pointing at a post that was shown, or one not yet judged,
leaves a post to be judged on its own merits, so this cannot hide anything unconnected
to a post your criteria matched.

It is evaluated at serve time rather than stored in a verdict, so it does not depend on
the order posts were classified in, and hiding something later takes its replies with it.
It is one level deep, and a manual `force_show` still beats it. The decision log's
**hidden by inheritance** filter lists these posts, shows which post each inherited
from, and notes when the model had judged it clean.

## Windows and retention

Three separate horizons, deliberately not one number:

| | Variable | What it does |
|---|---|---|
| **Feed window** | `FEED_WINDOW_HOURS` | How far back the feed *serves*. Older posts are **not deleted**, so widening it brings them back. |
| **Re-classification window** | `RECLASSIFY_WINDOW_HOURS` | How far back **Re-run recent only** re-judges. Older posts keep the verdict they have. |
| **Retention** | `RETENTION_DAYS` | The disk ceiling. Older rows are **deleted** for good. |

Editing a criterion changes the criteria version, which invalidates cached verdicts.
Nothing is re-classified automatically, because an edit would otherwise stampede the GPU
with the whole history. Until a post is re-judged, the skeleton falls back to its most
recent verdict from any version, so old posts stay filtered by the criteria as they stood
at the time. That is a deliberate trade: stale filtering on old posts, in exchange for
cheap edits.

**Keep `FEED_WINDOW_HOURS >= RECLASSIFY_WINDOW_HOURS`.** The reverse works, but spends
GPU time on posts nothing will serve. Keep `RETENTION_DAYS` comfortably wider than any
feed window you might widen to.

The image cache (`MEDIA_CACHE_TTL_HOURS`) is read only while classifying. Size it against
the feed window, since re-judging the whole window is when cache hits matter most. It is
the largest consumer of disk, roughly five times the database, so it is swept on a timer.
An image evicted early is simply re-fetched.

## Sharing the GPU

The model is loaded only while a classification run is happening, and unloaded the moment
it finishes. `qwen3-vl:8b-instruct` holds about 7.7 GB of VRAM including its vision
projector, which can leave too little for other workloads on a consumer card.
Classification is a queue, so it can wait.

Runs fire every `BATCH_INTERVAL_MINUTES` and whenever the owner opens the feed, capped at
`BATCH_MAX_POSTS` each so that a backlog drains over several short occupations.

- **Reloading is cheap.** A cold load takes about 3.5s on an RTX 3080, because the model
  is `mmap`'d and stays in the page cache.
- **An empty queue never loads the model.**
- **A partial load is treated as a failure.** When VRAM is short, Ollama does not error;
  it offloads layers to the CPU and runs an order of magnitude slower, holding the GPU
  *longer* for identical verdicts. The runner compares `size_vram` against `size` in
  `/api/ps`, aborts, unloads, and waits for the next trigger.

`keep_alive` is ignored on Ollama's OpenAI-compatible endpoint (ollama/ollama#11458), so
load and unload are separate native-API calls, isolated in `lifecycle.py`. Against a
backend that lacks them, the lifecycle disables itself and the model stays resident. Set
`MODEL_UNLOAD_AFTER_BATCH=0` for that behaviour deliberately.

### The interval and the grace period move together

Batching means posts sit unclassified between runs, so the fail-open valve has to be
wider than the interval or the newest posts would stream past it unfiltered. The example
configuration pairs a 15-minute interval with a 25-minute valve. If you lengthen one,
lengthen the other.

### Opening the feed triggers a run

An authenticated owner request to `getFeedSkeleton` **without a cursor** means the feed
was opened, as opposed to scrolled. That wakes the worker, debounced by
`DEMAND_WAKE_DEBOUNCE_SECONDS`.

This cannot freshen the view that triggered it; it makes the *next* refresh clean. The
wake is deferred past the response flush and every failure is swallowed, so a worker that
is down can never delay or break the feed.

## Model behaviour

**Use a non-thinking model.** On an RTX 3080, `qwen3-vl:8b` emitted around 18k characters
of chain-of-thought before its JSON, took 34s per post, and often exhausted its token
budget mid-object. `qwen3-vl:8b-instruct` does the same work in 0.7s with valid JSON.
Ollama's `think: false` has no effect over the OpenAI-compatible endpoint, so the model
tag *is* the fix. The worker logs a warning if reasoning traces come back.

**Images need context.** A 768px image costs roughly 1030 tokens, so a post with four, the
number sent at most by default, needs about 4600 against Ollama's default of 4096. A
context of 6144 fits that with room to spare, and uses about 0.3 GB less VRAM than 8192.

When a post overflows anyway, `VISION_OVERFLOW_POLICY` decides:

- **`pass`** (default): the post is shown unjudged. A post carrying that many images is
  usually art or photography, so it gets the benefit of the doubt. The decision log labels
  these *"shown — too many images to evaluate"*, and a filter lists them.
- **`shed`**: images are dropped one at a time until the request fits. This filters more
  thoroughly, at the cost of judging a truncated view of the post.

Either way the post gets a real cached verdict, so it is not retried on every run.

## Performance reference

Measured with `qwen3-vl:8b-instruct` on an RTX 3080, for a timeline of roughly 2,300 posts
a day. The average was 1.04s per post: 0.59s for text only and 1.64s with images, which
42% of posts had.

| Window | Posts | Database | Image cache | Full re-run |
|---:|---:|---:|---:|---:|
| 1 day | 2,274 | 16 MB | 81 MB | 39 min |
| 7 days | 15,918 | 115 MB | 565 MB | 4.6 h |
| 30 days | 68,220 | 493 MB | 2.4 GB | 19.7 h |

Throughput is not the constraint: at about 58 posts a minute, the worker is busy for
around 39 minutes a day. What a larger window costs is disk and the length of a re-run.
