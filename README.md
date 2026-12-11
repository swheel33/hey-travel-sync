# HEY Travel Sync

Reads reservation mail from HEY and keeps HEY Calendar events for flights, trains, buses, hotel
stays, and restaurant bookings.

## How it works

Every `POLL_MINUTES` (default 5) the container:

1. Lists the newest 50 threads in each box in `HEY_BOXES` (default `Imbox`, `Paper Trail`).
2. Skips threads it has already handled at the same revision, and scores the rest on subject,
   preview, and sender (`src/filter.ts`). Routine mail never reaches the model. A thread that
   has produced travel before is always re-read, so follow-ups such as cancellations are seen.
3. Reads the thread (with `From`/`To`/`Cc` headers) and its attachments with the `hey` CLI,
   parses `.ics` attachments deterministically (`src/ics.ts`), and sends them to Claude in one
   Messages API call with a JSON schema (`src/extract.ts`), using Claude Haiku 5.5 at medium effort
   by default (`CLAUDE_MODEL`, `CLAUDE_EFFORT`). The model has no tools and checks traveler ownership
   against your HEY account (`OWNER_NAMES`, `OWNER_EMAILS`).
4. Validates each reservation, renders its event (`src/reservation.ts`), matches against existing
   records and HEY Calendar (`src/sync.ts`, `src/store.ts`), and creates, updates, or deletes only
   events it manages.

A failed thread is retried with an hourly backoff, up to three times per revision. `status` lists
failures.

## Time zones

The model copies every time as printed, local to its place, and names the canonical IANA zone of
each end (`LGA` → `America/New_York`, `SIN` → `Asia/Singapore`). The code validates instants and
writes each end in its own zone using `hey`'s `--time-zone` and `--end-time-zone` flags.

Titles stay clean (`JFK → SIN`, `Amtrak PHL → NYP`, `Shangri-La Singapore`); flight/train numbers,
both local times, and confirmation codes live in the event notes. Hotel stays are all-day events
from check-in to check-out.

## Safety

- Email is untrusted. The prompt says so, the model has no tools, and output must match a schema.
- Reservations for other people (e.g., forwarded tickets where the owner isn't a traveler) are skipped.
- A cancellation deletes an event only when the email literally says "cancel" and the confirmation
  matches an event this app created.
- Reminders without times, upsells, and stays without a check-out are skipped rather than guessed.

## Setup

```sh
cp .env.example .env              # set ANTHROPIC_API_KEY
docker compose build
docker compose run --rm --entrypoint hey sync auth login --no-browser   # first time only
docker compose run --rm sync doctor
docker compose run --rm sync sync --dry-run --all --since-days 90
docker compose up -d
```

HEY credentials live in the `/data` volume. Other commands:

```sh
docker compose run --rm sync sync --dry-run --thread 2179079110   # debug one thread
docker compose run --rm sync sync --reprocess --since-days 30     # re-sync recent threads
docker compose run --rm sync status
```

## Development

```sh
bun install
bun test
bun run typecheck
```
