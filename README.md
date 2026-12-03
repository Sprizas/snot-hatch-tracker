
# SNOT Hatch Tracker

Automatically tracks pet hatches from every member of the SNOT clan in Pets Universe.

## Features

- Fetches the clan member list automatically.
- Checks each member's hatch history.
- Stores hatch records in Cloudflare D1.
- Prevents duplicate records using unique hatch IDs.
- Runs automatically every 15 minutes.

## Cloudflare configuration

Worker name: `snot-hatch-tracker`

D1 database: `snot-hatch-tracker`

D1 binding: `DB`

Entry point: `src/index.js`

## Endpoints

- `/` — Service status.
- `/health` — Database record counts.
- `POST /sync` — Manually trigger collection (requires ADMIN_TOKEN).

## Deployment

Deploy using Cloudflare Workers Builds or Wrangler.
