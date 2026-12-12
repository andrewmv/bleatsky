# Bleatsky

A self-hosted, private Bluesky feed that mirrors your Following timeline while
using a local LLM to filter out posts based on user criteria and contextual meaning.

## Why

Bluesky's built-in filters are limited to simple lists of mute words.

Bleatsky lets you filter on *meaning* instead, with yes/no questions such as:

- *Is this post promoting \<political idea\>?*
- *Is this post asking readers to \<take some action\>?*

Each post in your timeline is checked against your questions, including its attached
images, link cards, quoted post and thread context. Posts that match vanish silently,
as if they had hit a mute list. Everything else appears in its usual chronological order.

- **Works in any Bluesky client.** The result is an ordinary custom feed you can pin.
- **Private.** Anyone else who opens your private feed sees nothing.
- **Local.** Posts are judged by a model on your own hardware, not a third-party API.
- **Explains itself.** A web UI logs every verdict with the model's reason for it.
- **Fails open.** If the model is unavailable, you get an unfiltered timeline rather
  than a blank one.

Bleatsky serves a single account. To filter timelines for several people, run one
instance each.

## Requirements

- **A GPU with about 8 GB of free VRAM** for the recommended model. It was developed on
  an NVIDIA RTX 3080. The model is loaded only while classifying, so the card can be
  shared with other work.
- **[Ollama](https://ollama.com)**, or another OpenAI-compatible server that supports
  vision models and structured output.
- **A public hostname with HTTPS**, and a reverse proxy to serve it. Bluesky's servers
  call yours to fetch the feed, so it must be reachable from the internet.
- **A Bluesky app password** (Settings → Privacy and security → App passwords). Do not
  use your account password.
- **Docker** with Compose, or **Node.js 20+** and **Python 3.11+**.

## Setup

### 1. Prepare the model

```bash
ollama pull qwen3-vl:8b-instruct
```

Use the `-instruct` tag. Plain `qwen3-vl:8b` is a reasoning variant that is far slower
and often fails to produce a usable answer.

Ollama's default context window is too small for posts with several images, so raise it.
With a systemd install, run `sudo systemctl edit ollama` and add:

```ini
[Service]
Environment="OLLAMA_CONTEXT_LENGTH=6144"
# Only needed when running Bleatsky in Docker on Linux; see below.
Environment="OLLAMA_HOST=0.0.0.0"
```

Then run `sudo systemctl restart ollama`.

By default Ollama listens on loopback only, which containers cannot reach.
`OLLAMA_HOST=0.0.0.0` makes it listen on every interface, and Ollama has no
authentication, so firewall port 11434 from anything but your own machine and its
containers.

### 2. Configure

```bash
git clone https://github.com/andrewmv/bleatsky.git
cd bleatsky
cp .env.example .env
```

Edit `.env` and set at least these four:

| Variable | Value |
|---|---|
| `FEEDGEN_HOSTNAME` | Your public hostname, e.g. `bleatsky.example.com` |
| `BLEATSKY_OWNER_DID` | Your account's DID (see below) |
| `BSKY_IDENTIFIER` | Your handle, e.g. `you.bsky.social` |
| `BSKY_APP_PASSWORD` | The app password you created |

To look up your DID:

```bash
curl -s "https://bsky.social/xrpc/com.atproto.identity.resolveHandle?handle=you.bsky.social"
```

### 3. Run

**With Docker:**

```bash
docker compose up -d --build
```

The service listens on port **3300**. The compose file expects Ollama on the same
machine; if yours is elsewhere, change `LLM_BASE_URL` in `docker-compose.yml`, which
takes precedence over `.env`.

**Without Docker**, run the two processes side by side, starting the service first
because it creates the database:

```bash
cd service
npm ci
npm run build
npm start
```

```bash
cd worker
python3 -m venv .venv
./.venv/bin/pip install -e .
./.venv/bin/python -m bleatsky_worker.main
```

The service listens on port **3000**. Example systemd units are in [`deploy/`](deploy/).

### 4. Expose it

Only two paths should be public: `/.well-known/did.json` and `/xrpc/`.

> [!WARNING]
> The web UI and its API share the same port and have **no authentication**. Do not
> forward that port to the internet. Keep everything but the two paths above on a
> trusted network, or behind authentication at your proxy.

[`deploy/nginx-bleatsky.conf`](deploy/nginx-bleatsky.conf) is an example nginx
configuration that does this. Adjust the hostname, upstream address, certificate paths
and allowed address ranges. The certificate must exist before nginx will load it.

Check that your server's identity document is reachable before continuing:

```bash
curl -s https://bleatsky.example.com/.well-known/did.json
```

### 5. Publish the feed

This registers the feed on your Bluesky account. With Docker:

```bash
docker compose exec service node dist/scripts/publishFeed.js
```

Without Docker:

```bash
cd service && npm run publishFeed
```

Open the `https://bsky.app/profile/…/feed/bleatsky` link it prints and pin the feed.

The feed's listing is public and visible on your profile, but its contents are served
only to you. To remove it later, run `unpublishFeed` the same way; your database is
left alone.

### 6. Add a filter

Open the web UI (`http://localhost:3300` with Docker, `http://localhost:3000` without)
and add a question under **Criteria**. With no criteria, the feed is a plain mirror of
your timeline.

## Using it

- **Criteria**: the questions asked of every post. A post is hidden when *any* enabled
  question is answered yes at or above its confidence threshold. Raise a threshold to
  hide less; lower it to hide more.
- **Decision log**: every post, its verdict and the model's reasoning, with buttons to
  override a verdict.
- **Test bench**: try your criteria on pasted text without recording anything.
- **Overrides**: always show or always hide a post or an author. A post rule beats an
  author rule, and both beat the model.

New posts are classified in batches, every 15 minutes by default and whenever you open
the feed. A new post is held back until it has been judged, or until
`FEED_GRACE_SECONDS` runs out.

When a post is hidden, its direct replies, quotes and reposts are hidden too. Set
`FEED_INHERIT_HIDDEN=0` to turn that off.

### Writing good criteria

The model is asked your questions verbatim, so wording matters.

- **Ask about the post, not the author.** "Is this post promoting X?" works. "Is this
  person an X supporter?" invites speculation.
- **Separate mentioning from advocating.** "Is this post about X?" also hides news
  reports and criticism.
- **One idea per question.** Two simple criteria work better than one compound one.
- **Start at 0.5 and watch the log.** If you disagree with a verdict, read the reason
  given, then try raising the threshold before rewording.

Editing a criterion applies to new posts only. To apply it to existing ones, use the
buttons on the Criteria tab:

| Button | Re-judges |
|---|---|
| **Re-classify the whole feed window** | Everything the feed can currently serve. Use this once you have settled on wording. |
| **Re-run recent only** | The last `RECLASSIFY_WINDOW_HOURS`, as a quick check |
| **Retry failed posts** | Posts the model previously failed on |
| **Re-run all retained** | Everything in the database |

## Configuration

Settings live in `.env`, and [`.env.example`](.env.example) describes all of them.
Restart both processes after a change; with Docker, run `docker compose up -d`. The ones
you are most likely to change, with the values `.env.example` sets:

| Variable | Value | Effect |
|---|---|---|
| `LLM_MODEL` | `qwen3-vl:8b-instruct` | Any vision model your server offers; avoid reasoning models |
| `LLM_BASE_URL` | local Ollama | Any OpenAI-compatible endpoint |
| `VISION_MODE` | `always` | `when_no_text` skips images on wordy posts; `never` ignores images |
| `VISION_OVERFLOW_POLICY` | `pass` | When images exceed the model's context: `pass` shows the post unjudged, `shed` judges it on fewer images |
| `BATCH_INTERVAL_MINUTES` | `15` | How often posts are classified |
| `MODEL_UNLOAD_AFTER_BATCH` | `1` | `0` keeps the model in VRAM between runs |
| `FEED_GRACE_SECONDS` | `1500` | How long an unjudged post is held before being shown anyway. Keep it longer than the batch interval. |
| `FEED_WINDOW_HOURS` | `24` | How far back the feed goes; `0` for no limit |
| `RETENTION_DAYS` | `30` | Older posts are deleted from the database; `0` keeps them forever |
| `FETCH_LINKED_PAGES` | `0` | `1` also reads linked articles, which contacts third-party sites from your IP address |

## Troubleshooting

- **The feed is empty.** Check that `BLEATSKY_OWNER_DID` is the account you are signed
  in with, and that the `did.json` check in step 4 works. The service logs rejected
  requests.
- **Nothing is being filtered.** The status line at the top of the web UI shows whether
  the worker and model are reachable. With Docker on Linux, the usual cause is Ollama
  listening on loopback only.
- **Runs are aborted.** Something else is using the VRAM. Bleatsky refuses to run a
  model that is partly offloaded to the CPU, and retries at the next run.
- **A hidden post still appears above a reply.** Bluesky adds that context itself, so
  the feed cannot remove it.

## Limitations

- The feed goes back only as far as Bleatsky has been collecting, plus an initial
  backfill on first run.
- The service and worker must run on the same machine, because they share a SQLite file.
- Sign-in uses an app password; OAuth is not supported yet.

## Development

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for the architecture, design rationale,
performance measurements and tests.

## License

[MIT](LICENSE)
