# CLAUDE.md

Guidance for AI coding agents, and for anyone curious how they are used here. Bleatsky
was developed with substantial help from [Claude Code](https://claude.com/claude-code),
and this file is the project-specific context an agent is given.

Read [README.md](README.md) for what the project does and how it is set up, and
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for architecture and rationale. Read the
relevant section of the latter before changing feed visibility, scheduling or the prompt.

## Overview

Two processes share one SQLite file:

- `service/`: TypeScript on Node 20+. Feed endpoint, timeline ingester, web UI and API.
- `worker/`: Python 3.11+. Classifies posts against an OpenAI-compatible vision model.

## Commands

```bash
# service
cd service && npm ci
npm run typecheck
npm test                                              # typechecks, then runs all tests
node --import tsx --test test/skeleton.test.ts        # one file

# worker
cd worker && python3 -m venv .venv && ./.venv/bin/pip install -e ".[dev]"
./.venv/bin/python -m pytest
./.venv/bin/python -m pytest tests/test_prompt.py     # one file

# both together, from the repo root; needs both installs above, but no GPU or account
./scripts/integration-test.sh
```

Run the suite for whichever side you changed. Run the integration test as well for
anything touching the schema, the service/worker boundary or scheduling.

## Invariants

Breaking one of these can fail quietly, so treat them as requirements:

- **The feed is private.** Only a verified token from `BLEATSKY_OWNER_DID` gets posts.
  Everyone else gets an empty feed with a 200, not an error.
- **The skeleton request does no slow work.** `getFeedSkeleton` is one indexed SQLite
  query. No LLM calls, and nothing awaited from the worker.
- **It fails open.** Model, worker or GPU trouble must lead to unfiltered posts, never a
  blank or frozen feed.
- **The service computes the criteria version; the worker only reads it.** Never
  recompute the hash in Python. Call `refreshCriteriaVersion` after any write to
  `criteria`.
- **Editing criteria re-classifies nothing on its own.** Re-runs are always explicit.
- **The model is unloaded after each run** unless configured otherwise, and an empty
  queue never loads it.
- **Outbound fetches stay restricted.** Images come only from the hosts allowed in
  `media.py`. Linked pages are opt-in, and `linkpreview.py` refuses private addresses.
- **The web UI and worker API have no authentication.** Do not add documentation or
  default configuration that exposes them publicly.

## Conventions

- **Migrations:** add a new numbered file in `schema/`. Never edit an existing one, since
  applied files are recorded by name and not re-run.
- **Visibility rules:** their precedence is implemented in `feed/skeleton.ts`, and the
  inheritance rule is mirrored in the decision-log queries in `api/routes.ts`. Keep them
  in step.
- **Settings:** read them in `service/src/config.ts` or `worker/bleatsky_worker/config.py`,
  and document them in `.env.example`. The two processes share one `.env`.
- **Prompt changes:** keep every enabled criterion in one request. Do not add blanket
  rules against inference; they were tried and measurably hurt accuracy, as the docstring
  in `prompt.py` explains. The test suite cannot judge model quality, so say so if a
  prompt change has not been tried against a real model.
- **Comments** explain why, not what. Keep existing rationale accurate when the code
  around it changes.
- **Tests** are named as statements of behaviour and must not depend on a developer's
  `.env`, the network or a GPU.
- **Docs:** user-facing setup goes in the README, internals in `docs/DEVELOPMENT.md`.

## Private data

- Never commit `.env`, databases, or anything copied from a real timeline.
- Use invented posts, handles and DIDs in tests and examples, and `example.com` hostnames.
- Do not run `publishFeed` or `unpublishFeed` unless asked. They change the owner's public
  Bluesky profile.
