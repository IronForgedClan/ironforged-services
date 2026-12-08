# ironforged-services

Cloudflare Worker for Iron Forged. Auth, RBAC, clan, attendance, seasonal event, plugin endpoints.

Read `AGENT_CONTEXT.md` in this repo first if it exists (gitignored, local only).

- Branch: **`dev`** → staging `api.ironforged.dev` (isolated `*-dev` D1/R2). `main` → prod. Default to `dev`.
- Bump `package.json` / `version.json` with the change. Pending notes → `CHANGELOG.pending.md`.
- Prefer `npm run deploy:staging:doppler` for manual deploys. Never print secrets or env values.
- WOM only through `src/lib/wom.js` (CI enforces). New or busier third-party calls need a requests/day estimate and the owner's OK first.
- RBAC lives in `auth-db`. Treat role/permission migrations carefully; confirm `*-dev` vs prod before any migration.
- Staging login: set `DEV_LOGIN_RSN` and `DEV_LOGIN_PREVIEW_URI` (your local editor preview link prefix, ending `?url=`), then `npm run dev-login:doppler -- https://dev.ironforged.dev/staff` (12-hour session, staging only, never prints the token).
- After `git push`, watch Actions (CI only; deploys come from Workers Builds or the Doppler scripts, see README "Deploying").
- Staging "preview as": a super admin's site sends `X-Preview-As` (`member:<id>`, `logged-out`, `rank:<rank>[;team=<slot>][;<flag>]...  (events, pvm_mentor, seasonal, discord, recruitment, web_admin)`) and the API acts as that identity. Honoured on staging only, never for non super admins (`src/lib/preview.js`).
- Staging outbound guard: on staging, non-GET Discord webhooks, Google Sheets/Apps Script and sesh worker calls are not sent (`src/lib/stagingOutbound.js`).
