# ironforged-services

The backend for the Iron Forged clan site and RuneLite plugins, running on Cloudflare Workers.

It provides a single API surface for authentication, clan data, and event tooling used by the
clan's website and RuneLite plugins. External credentials are held only here (the gateway pattern), so
downstream services never hold their own secrets.

## Responsibilities

- **Authentication** — Discord OAuth2 sign-in and session management.
- **Access control** — role- and permission-based authorization for members and staff.
- **Clan data** — members, points/ranks configuration, profiles, and rankings.
- **Seasonal event** — reads a Google-Sheet-backed event and serves its live state.
- **Attendance** — event attendance records and bulk imports.
- **Integrations** — Wise Old Man, the event calendar sync, and Google Sheets.
- **Iron Forged API mirror** — cron sync of mithril (staging) / runite (prod) members,
  scores, score breakdowns, and ingots into D1 (30 req/min/route budget). **Iron Forged is the
  upstream source of truth for clan points; the D1 mirror is the read SoT** the website hits
  (`points_source: ironforged`, or `unavailable` when not synced yet). There is no WOM points
  fallback. WOM remains enrichment only (combat level / monthly XP / competitions) and is linked
  from the UI; a WOM vs IF audit suite is planned separately.

## Hosts

Every hostname derives from the `SITE_DOMAIN` var in `wrangler.jsonc`.

| Env            | URL                             | Notes                            |
| -------------- | ------------------------------- | -------------------------------- |
| **Production** | `https://api.<SITE_DOMAIN>`     |                                  |
| **Staging**    | `https://dev-api.<SITE_DOMAIN>` | Isolated `*-dev` D1/R2, no crons |

## Health check

```bash
curl https://api.<SITE_DOMAIN>/health
curl https://dev-api.<SITE_DOMAIN>/health
```

Iron Forged API secrets (Doppler -> Worker): `IRONFORGED_DEV_API_KEY`, `IRONFORGED_PROD_API_KEY`.
Optional override: `IRONFORGED_API_BASE`.

## Stack

- **Runtime:** Cloudflare Workers
- **Storage:** Cloudflare D1 (SQLite) and R2 (object storage)
- **Auth:** Discord OAuth2
- **CI:** GitHub Actions runs the tests; deploys are below

## Development

```bash
npm install
npm run dev      # wrangler dev
npm test         # vitest
```

## Configuration

Runtime configuration lives in `wrangler.jsonc`. All secrets (OAuth, signing, service, and
third-party API keys) are provisioned separately via `wrangler secret put <NAME>` and are never
committed to the repository. Staging secrets need `--env staging`. See the comments in
`wrangler.jsonc`.

## Deploying

GitHub holds no secrets. Both paths run the same npm scripts against the same `wrangler.jsonc`.

**Cloudflare Workers Builds (intended steady state).** Connect the repo in the Worker's Settings > Builds with:

- Production branch `main`, deploy command `npm run deploy:prod`.
- Non-production branch `dev`, deploy command `npm run deploy:staging`.
- Build token: the one Workers Builds creates for itself.

**By hand (fallback).**

```bash
npm run deploy:staging:doppler   # staging (dev-api hosts)
npm run deploy:prod:doppler      # production, only when releasing
```

These run under the `ironforged-ci` Doppler project, which holds the deploy token. Worker runtime
secrets reach the Worker through Doppler's Cloudflare Workers sync on the `ironforged-services`
project, not through the deploy command.

## License

MIT
