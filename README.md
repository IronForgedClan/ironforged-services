# ironforged-services

The Cloudflare Worker behind the Iron Forged clan site and its RuneLite plugins: Discord login,
roles and permissions, clan data, seasonal events, attendance and the plugin API. External
credentials (Iron Forged API, Wise Old Man, Discord, Google) live only here, so the site and the
plugins hold no secrets.

Iron Forged's own API is the source of truth for clan points, ranks and ingots. A cron mirrors it
into D1 and the site reads the mirror. Wise Old Man only adds XP and name-change data.

## Hosts

Every hostname derives from the `SITE_DOMAIN` var in `wrangler.jsonc`.

| Env        | URL                          | Notes                                                   |
| ---------- | ---------------------------- | ------------------------------------------------------- |
| Production | `https://api.<SITE_DOMAIN>`  | One every-minute cron; each job decides whether it runs |
| Staging    | `https://api.ironforged.dev` | Isolated `*-dev` D1/R2, no crons                        |

`GET /health` answers with the version and a D1 probe.

Two switches, both off unless set to the string `"true"`: `CRONS_ENABLED` (the crons do nothing
without it) and `MAINTENANCE` (every write gets a 503 "Moving servers, back shortly.").

## Layout

```
src/
  index.js            Worker entry: CORS, rate limit, dispatch by path prefix, scheduled crons
  version.js          version string served by /health
  db/init.js          the whole schema, by database: AUTH_DB, EVENT_TRACK_DB (by area), ATTENDANCE_DB
  routes/
    auth/             session.js (login, callback, /auth/me, logout, page access), users.js (/auth/admin/*)
    clan/             index.js dispatcher, then one file per area: members, profile, suggestions,
                      seasonalAdmin, submitDrop; shared helpers in shared, sheets,
                      seasonalEvent, seasonalSheet
    *.js              attendance, delve, dropCatalog, dropInbox, forgeHeat, health, homepageSlides,
                      internal, media, osrs, publicApi (/plugins/*), seasonalSignups, sesh, admin
  lib/                domain logic the routes and crons share (one area per file)
  utils/              auth (session, permissions, rate limit), cors, jwt, response
  data/               drop catalog seed
scripts/              CI checks, staging login, the one-time import from yume-api, one-off ops scripts
test/                 route tests (workerd via @cloudflare/vitest-pool-workers); src/lib/*.test.js are unit tests
archive/              retired features kept for reference (see each README); not bundled, linted or tested
```

Every file opens with a header saying what it does and who calls it; route files list their routes
and the permission each needs.

## npm scripts

| Script                                                | What                                                                  |
| ----------------------------------------------------- | --------------------------------------------------------------------- |
| `dev`                                                 | `wrangler dev`                                                        |
| `test`, `test:coverage`                               | Vitest (all suites / lib suites with coverage, as CI runs it)         |
| `lint`, `lint:all`                                    | ESLint (lib + tests / everything)                                     |
| `format`, `format:check`                              | Prettier write / check                                                |
| `check:wom`                                           | Fails if Wise Old Man is called anywhere but `src/lib/wom.js`         |
| `deploy:staging:doppler`, `deploy:prod:doppler`       | Deploy with the token from the `ironforged-ci` Doppler project        |
| `secrets:staging:doppler`, `secrets:prod:doppler`     | Push the `ironforged-services` Doppler config to the Worker's secrets |
| `db:schema:staging:doppler`, `db:schema:prod:doppler` | Create the tables on the clan D1s (no-op when they exist)             |
| `dev-login:doppler`                                   | Mint a 12-hour staging session (staging only)                         |

`deploy:staging` / `deploy:prod` are the bare `wrangler deploy` calls the Doppler scripts wrap.

## Bot API

A read-only `/v1` API for Discord bots, documented at `/docs` on the API host (for example
`https://api.ironforged.gg/docs`). The contract is `openapi/v1.yaml`; `npm run openapi:build`
regenerates `src/generated/openapi.json`, which the Worker serves unauthenticated at
`/v1/openapi.json` (cached 5 minutes). CI fails on a stale copy, on `redocly lint`, and when a
registered route and the spec disagree (`src/routes/v1/contract.test.js`).

- Keys are `ifk_...` bearer tokens, issued by staff via `POST /admin/api-clients` and shown once.
  `DELETE /admin/api-clients/:id` revokes one and answers 404 for an unknown or already revoked id
  (admin route, not part of the bot spec).
- Limit: about 120 requests per minute per key, counted per isolate, so approximate.
- Errors use `{ "error": { "code", "message" } }`; 429 carries `Retry-After`, 502 is
  `upstream_unavailable`.
- `GET /v1/attendance/members/{rsn}` returns a bare object; `/v1/metrics/summary` reports
  `seasonalDrops` and `eventsThisRange` as null when their source failed.
- `/docs` loads Scalar from jsDelivr, pinned to one version with an SRI hash (`src/routes/docs.js`).

## CI

GitHub Actions (`.github/workflows/ci.yml`) runs on every push and PR to `dev` and `main`. It
holds no secrets and deploys nothing.

- **Static analysis:** Prettier check, ESLint, `check:wom`, `openapi:check` and `redocly lint`, the import script tests, and a dry-run
  build of the Worker for staging and prod (catches broken lazy imports no test reaches).
- **Library unit tests:** `src/lib/**` with coverage.
- **Route integration tests:** `test/` against workerd with local D1/R2.
- **Version verify:** `version.json` matches `package.json`.

## Deploying

Both paths run the same npm scripts against the same `wrangler.jsonc`.

- **Cloudflare Workers Builds (intended steady state):** production branch `main` runs
  `npm run deploy:prod`, branch `dev` runs `npm run deploy:staging`.
- **By hand:** `npm run deploy:staging:doppler`, or `npm run deploy:prod:doppler` when releasing.

Runtime secrets are not part of a deploy: change them in Doppler (`ironforged-services`, configs
`stg` / `prd`), then run `npm run secrets:staging:doppler` or `secrets:prod:doppler`. Staging
secrets need `--env staging`, which the script adds.

### Cutover order

A fresh database has no tables (the Worker creates them lazily per route), so the order matters:

1. `npm run db:schema:prod:doppler` (idempotent; the clan account only)
2. `node scripts/import-from-yume.mjs ...` (stops with "run db:schema first" if a table is missing)
3. `npm run deploy:prod:doppler`

## License

MIT

`APPLICANTS_SHEET_ID` (the recruitment applicants Google Sheet, which stays public "anyone with the link can view"; the route reads its public CSV export, so no Google credentials are involved) backs `GET /admin/recruitment/applicants`: super admins, `view_admin` holders and the Recruitment Team role; 503 until the secret is set.

Built with AI assistance (Claude Code).
