# Changelog

High-level release notes for **ironforged-services** (Cloudflare Worker). The 2.x and older sections are the history of the API it was ported from. Session notes land in `CHANGELOG.pending.md` until a version ships.

**Versioning note:** Through mid‑July 2026, `package.json` stayed at `0.0.0`. Sections marked **pseudo** are retrospective era labels. From roughly **2.6.x** (late Jul) and especially **2.10.0+** (Aug), versions match real bumps / commit subjects.

---

## API v2.14.0

- Delve claims record when the tile opened and the player's timezone; the AI check reads the screenshot overlay time and marks a drop from before the tile opened as likely invalid, so it is never auto-approved.

## API v2.13.2

- The AI check no longer records the event passphrase as a claim's exact item.

## API v2.13.1

- Bot API: `/v1/seasonal/delve/items` counts approved Delve claims per exact item, with `team` and `task` filters, so "any" tiles show what was actually obtained.
- The AI check on each claim now also reads the exact item name; staff can correct it in the drop inbox.

## API v2.12.0

- Staff: the Delve live page can load any team's board exactly as its members see it

## API v2.11.1

- Seasonal: adding pieces to a Delve tile that already has claims keeps its progress

## API v2.11.0

- Seasonal: a Delve tile can be finished in more than one way, like all 4 zealot pieces or 25 amulets of the damned

## API v2.10.0

- Staff: the drop inbox can sort submissions by team

## API v2.9.1

- Bot API: Delve board routes for bots holding the new `delve:read` scope
  - task pool, team standings, each team's tiles with unlock and completion times, and the claims feed
  - tile unlock and completion feed, player contributions, and one task across every team
  - every list can be filtered by team
- Seasonal: a player can be linked to a second RSN, so either name finds their team (website and plugin)

## API v2.6.1

- Seasonal: Delve tiles that need one of each piece (like Skull of Vet'ion + Fangs + Claws) refuse a second claim for a piece already sent; a rejected piece can be sent again

## API v2.5.0

- Seasonal: Claude can approve a Delve claim by itself when the screenshot shows the drop and the event passphrase; staff can switch this off for the whole event or for single tiles, and anything it can't confirm waits for staff
- Seasonal: the Delve board shows your team's claims, including rejected ones with staff's reason
- Seasonal: you can submit a Delve claim for a teammate
- Seasonal: the staff "complete tile" override is gone

## API v2.2.0

- Seasonal: the Teams page can list every team and its players, and knows which team you are on
- Clan bot API: team standings are gone, and drops no longer say which team they were for, so no team can see another team's progress

## API v1.30.0

- RuneLite plugin: the last finished Boss/Skill of the Day/Week competitions with final standings, under the live ones

## API v1.29.0

- RuneLite plugin: the clan's running Boss/Skill of the Day/Week competitions with standings, for the plugin's new Competitions section

## API v1.28.0

- Seasonal: members who joined the clan after sign-ups opened can now sign up and be invited to groups
- Staff can give and remove team roles on the Users page again; ranks still follow the Iron Forged roster

## API v1.26.0

- Read-only bot API for the clan bot (events, attendance, competitions, seasonal event, activity, status) with scoped keys; docs at api.ironforged.gg/docs
- ironforged.dev is now staging (site ironforged.dev, API api.ironforged.dev); the live site and API are ironforged.gg only
- Delve: item icons now show for untradeable items too (pets, Tokkul, uniques), found once on the OSRS Wiki and kept on our side
- Profile activity marks the monthly XP as unknown when Wise Old Man doesn't answer, instead of reporting 0
- Seasonal sign-ups: a leader who withdraws hands the group to the next member who accepted (it only disbands if nobody has)
- Seasonal sign-ups: players who leave the clan, or are banned or blacklisted, are removed from sign-ups automatically while sign-ups are open
- Every hostname (CORS, login return URLs, OAuth callback, health probes) now derives from one `SITE_DOMAIN` setting; with it unset the Worker trusts no Iron Forged origin
- Staff roles now come only from the Iron Forged API role (Moderator is staff, Leadership is admirals) plus a `SUPER_ADMIN_IDS` secret; the role and permission editor routes are removed (`ADMIN_USER_IDS` is gone)
- Crons stay off and writes can be paused for a move: CRONS_ENABLED and MAINTENANCE flags (writes get a 503 "Moving servers, back shortly.")
- Images are stored as R2 keys and served by the API itself at /media/<key> (drop screenshots, homepage photos, rank icons), so changing the site domain needs no data change
- Staff Health and Metrics pages show only Iron Forged: API, site, sesh worker, crons and plugin endpoints (no Firebase or GitHub rows); analytics now read with a read-only `CLOUDFLARE_METRICS_TOKEN` and say "not configured" instead of failing when it or `CLOUDFLARE_ACCOUNT_ID` is missing
- Staff Weekly Recap: the RSN-to-Discord lookup it uses now checks events team and brigadier+ on the server, not just in the page
- Staging import script can take a separate read-only R2 token for the old buckets (`SOURCE_R2_CLOUDFLARE_API_TOKEN`)
- Clan feed: item icons load from the clan's own API
- Plugin events panel and staff events calendar load again (the API now points at the clan's sesh calendar worker)
- Staff: new read-only recruitment applicants list from the applicants Google Sheet's public CSV export (`GET /admin/recruitment/applicants`)
- Bot API keys expire (30, 90 or 365 days, default 90) and can be edited, renewed and assigned to a holder; production and staging keys can be managed from either site
- Seasonal sign-ups: the party view carries each member's ingots and whether they cover the entry cost
- Drop inbox: Claude suggests whether a submission looks valid (staff still decide; off until `ANTHROPIC_API_KEY` is set)
- Staff users: rank mismatches, login stats, a per-person audit, and purging site logins of people not on the roster
- Staff Health and Metrics: 24-hour strips, overdue crons, version drift, route drill-downs and outbound call counts
- Production copies each cron job's results into staging, so staging stays current without calling outside services

## 2.56.0 — 2026-11-28

- Seasonal sign-ups only exist for an event with sign-up dates: until staff set them, members get nothing about the event from the sign-up routes (staff still see it), and the public visibility answer now says whether sign-ups exist so the site can hide its Seasonal entry.
- Delve board loads count a team's claims through a new index instead of scanning every pending or approved drop, so the board stays fast with a couple hundred players.
- Delve: the staging-only debug "complete tile" is now "Staff Override: Complete Tile", available on prod to seasonal event staff only, and every use is written to the audit log.
- Seasonal sign-ups: staff "Update" moves every applicant to the front of the Iron Forged ingot refresh (no extra API calls; prod refreshes 10 members a minute).
- Seasonal sign-ups: the sign-up page shows the event before sign-ups open (signing up still waits for the server-side open time), and a name search suggests eligible clan members when inviting.
- Staging only: a debug route marks an open Delve tile complete for your team, and staff can keep editing a Delve event (tasks, row order, board size, full board regenerate) after it starts. Production is unchanged.
- The public plugin catalog (`GET /plugins/seasonal`) no longer includes the event ID. That ID unlocks the team roster, so players now only get it from staff.
- Staging only: staff can clear a Delve event's board history (every generated board, every tile claim, and tasks in rows past the board size) so a resized board can be regenerated.
- Members can sign up for the seasonal event on the website during a staff-set window, form groups of up to 5 by invite and accept, and see their group's status; staff get a sign-up report with each player's ingots against the entry cost and can edit sign-ups and groups.
- Seasonal sign-ups: group members get their own controls (leave, not disband), invites to players with no linked Discord are refused, and the staff report flags pending invites and groups by leader name.

## 2.49.0 — 2026-11-26

- Seasonal teams now belong to the current seasonal event, so Config, Teams and Delve all work on the same event. (The roster used to be stored under the drop-inbox id, which didn't match the event being edited.) The drop-inbox id is only used when no event exists. Rosters saved under the old id stay in the database but no longer show.
- The event staff are setting up wins: a draft event now outranks one that has already ended when picking the current event.
- Plugin team sync is keyed by the event id instead of the admirals-only lock: `GET /plugins/seasonal/teams` returns the roster only when `event_id` names the current event (case-insensitive), even while the site is locked. A missing or wrong id gets an empty roster, and other events' rosters can no longer be fetched by id.

## 2.48.3 — 2026-11-26

- Plugin team sync under the staff seasonal lock now gets an empty roster (200) instead of a 404, so the plugin shows "no teams" rather than "Team sync failed: HTTP 404". Still names no event or team.

## 2.48.2 — 2026-11-26

- Plugin team roster (`GET /plugins/seasonal/teams`) now follows the staff seasonal lock: while the event is set to admirals only, the plugin gets "No active seasonal event" (404) instead of the team names and members.
- New `GET /admin/devops/health` (dev ops access) for the staff Health page: both Iron Forged APIs, both site builds, the calendar worker, the Iron Forged bot and score mirror, plus 24h outbound call health per outside service from existing counts (no new third-party calls). Cached 60 s; outbound counts 5 min.
- Seasonal config save clears the cached seasonal visibility answer, so changing who can see the event from the Event form takes effect immediately instead of up to a minute later.
- Delve tile icons (staging): tasks take an OSRS `item_id` (single save, bulk upload). `GET /clan/seasonal-event/delve/items?q=` searches item names for staff, from the OSRS Wiki item list cached for 7 days (one outside request per week). `GET /clan/seasonal-event/delve/icon/:itemId` serves the icon from R2, fetching it from the Wiki only the first time any task uses that item. The member board only names an item on tiles the team has opened.
- Delve board size per event (staging): `board_rows` (3-12) and `board_cols` (5-20) on the seasonal event, saved through the config route and defaulting to 9 x 15. Task rows, the per-row cap, board generation and the unlock wrap all follow it; `GET /delve/tasks`, the board and `/live` report `rows` and `cols`. Changing the size clears generated boards and is refused once the event starts.
- Fix (staging): clan, seasonal, drop-inbox, attendance and RFL routes could hang forever on a Worker instance after a request was cancelled while the instance was still setting up its tables (e.g. a page reload during a cold start). Each instance now shares a "tables ready" flag instead of the first request's in-flight setup, so a cancelled request can no longer wedge the others.
- Delve setup guards (staging): a row can no longer be pushed past 15 by adding one task or moving one in (409 "row N is full"). `GET /delve/tasks` also returns `starts_at` and `locked`, the same start rule the write routes enforce.
- Plugin: `GET /plugins/seasonal/view` serves your team's seasonal board as display pieces (Delve in v1).
- Delve row order (staging): `PUT /clan/seasonal-event/delve/rows/:n/order` with `{ task_ids }` sets a row's task order (used when its shuffle is off). The ids must be exactly that row's tasks; refused once the event starts.
- Delve pets and fixed rows (staging): a claim can be sent as a pet (`use_pet`), which completes the tile on approval whatever its screenshot count; each team gets one pet per row (a pending or approved pet uses it, a rejection frees it), and the board lists `pet_rows_used`. A pet only completes an open tile; it never opens a locked one. Each row can turn shuffle off (`PUT /clan/seasonal-event/delve/rows/:n`); that row is then laid out in upload order for every team at the next Generate boards. Tasks remember their upload order.
- Delve multi-count tiles (staging): a task can need several screenshots (`required_count`, 1-50, default 1; a fifth `count` column in bulk upload). Each approved screenshot counts once, from anyone on the team; the tile completes and opens its neighbours when the count is reached. Tiles report progress (approved / pending / required). Teammates can submit at the same time up to the count still needed; approving past the count is refused.
- Delve bulk task upload (staging): `POST /clan/seasonal-event/delve/tasks/bulk` adds many tasks in one go, or replaces every task (and clears generated boards) with `replace: true`. The whole upload is refused if any line is bad or a row would pass 15. No task can be added once the event has started.
- Delve Bingo seasonal event (staging): a new event type with a hidden 9 x 15 board per team, shuffled per row from staff-defined task pools. Teams see only their own board and only tiles they have opened; locked tiles never leave the API. Members submit a screenshot per tile on the website; claims land in the Drop Inbox (new Delve filter) and an approval opens the tiles beside it and, once the whole column above is done, below it. Staff define tasks, generate boards (frozen once the event starts) and watch every team live. Before the start time the board stays hidden, tasks cannot be deleted or moved between rows once it starts, and a claim whose screenshot fails to upload is refused instead of saved without proof. The Seasonal Team role now also sees the seasonal event while it is hidden from members.
- Security (staging): a manage_users holder can only grant or remove roles whose permissions they already hold, and can only edit, ban or re-role users at or below their own access (env super-admins are off-limits), on every route including the Discord bulk import. A ban ends existing sessions at once. Permissions from a deleted role stop applying. Web drop-submit only accepts PNG/JPEG/WebP; stored screenshots and the XP race model are always served with a safe type and nosniff. A plugin session can only submit under its own linked RSN. The Iron Forged mirror no longer retries a failing member every minute (each attempt waits for the next hour).
- Dev login (staging, local command only): `npm run dev-login:doppler -- <url>` opens a staging page logged in as `DEV_LOGIN_RSN` in the Agent Cockpit Preview, with a normal 12-hour session. Only `dev.ironforged-pages.pages.dev` and `localhost` are accepted, and the token is never printed. No Worker change.
- Ref games (staging only): the clock no longer stops at 2:00, only at 0:00, and opening a booth review starts its countdown at once. `POST /ref/games?key=K` makes one game per key: a repeated or retried create with the same key returns the same game instead of a second one.
- Login: the session token is only handed back to our own sites (ironforged.gg, yumekui.sh, emuy.gg and the ironforged-pages / yumekui-pages previews on pages.dev) over https. Any other *.pages.dev site, or plain http outside localhost, now returns to the default page without a token. The Fractured Archive raid points map to `the_fractured_archive` whether Iron Forged labels it with or without "The".
- WOM budget: Forge Heat records each attempt before calling Wise Old Man, so a WOM outage waits for the next 6-hour window instead of retrying every minute (cron and the /forge-heat page refresh). Profiles only ask WOM about known clan RSNs. Seasonal analytics window overrides and refresh are staff-only and cached by date. The XP race sync button calls WOM at most once per 10 minutes.
- Ref games (staging only): rfl.gg/ref can run a game shared live between screens. `POST /ref/games` starts one and returns a 6-character passcode; refs join with it over `GET /ref/games/:id/ws` and every screen sees each change at once, the clock stopping on time server-side. An identical tap from a second ref within 2 s is dropped as a double tap. `GET /ref/games` lists live games and `GET /ref/games/:id` keeps a game readable after it ends (6 h after the last action). Any ref can end a game early (`{t:'end'}` on the socket); it leaves the list at once and stays readable. Limits: 5 new games per 10 minutes per IP, 20 live games, 10 wrong passcodes per minute per IP per game. Screens get each change before the database write, a plain-text `ping` on the socket gets `pong` (keepalive), ending a game first applies any clock stop that was due, and an older database write finishing late no longer leaves an ended game listed as live. The rfl.gg dev site (`https://dev.rfl.gg`) is an allowed origin. `GET /ref/games` also returns the server time (`now`) so the list can show running clocks correctly on a device whose clock is off.
- Usage metrics: every outbound call (by service and feature), API request (by route) and cron tick is counted in Workers Analytics Engine. `GET /admin/devops/metrics` (devops access) returns them with Cloudflare zone traffic, Worker and D1 analytics for 24h / 7d / 30d, cached 10 minutes.
- WOM load: every Wise Old Man call goes through one client that caches by path (shared across visitors, routes and cold starts), merges identical in-flight calls, and stops all WOM calls for at least a minute after a 429 instead of retrying. Profiles make two cached WOM calls per player per 15 minutes instead of four uncached ones, reading BOTW/SOTW ranks from the shared competition leaderboards rather than WOM's slow per-player standings; the seasonal breakdown serves a snapshot for 6 hours and ignores refresh until it is 30 minutes old; Forge Heat recomputes every 6 hours instead of hourly. CI fails if WOM is called anywhere else.
- Removed the unused open `/osrs/wom/player`, `/player/update`, `/player/gains`, `/group`, `/group/members` and `/search` pass-throughs; `month-stats` and `botw-sotw` only serve the Iron Forged group.
- RFL: hosted games — host with a passphrase, join by passphrase or from the list, host-assigned teams with colours; while a game is live, contacts between its players count toward that game, and a player touching someone outside it is flagged (`nonmember_contact`).
- RFL: RuneLite clients report enabled plugins and player contacts to /plugins/rfl/report; matches, players and corroborated contacts are readable at /plugins/rfl/*. Any report feature a player turns off (plugin list, contacts, nearby players) is stored per player and per match and returned as `featuresOff` so rfl.gg can flag it.
- WikiSync proxy: GET /osrs/wikisync/player returns a player's quest and diary completion from the OSRS Wiki, for tools (like Google Sheets) that WikiSync blocks directly.
- Forge Heat can be run on demand via an internal route, so staging (which has no cron) can produce a reading.
- Forge Heat: a daily 0-100 score for how active the clan has been over the last seven days, from Wise Old Man hours and RuneProfile achievements, served at GET /forge-heat.
- RFL hosted games have a fixed third team, Referees (`R`), that hosts can assign players to.
- RFL: the retired match code and team are gone from the read routes (`code`, `matchCode`, `team`, `codeMismatch` and the `?code=` filter on `/plugins/rfl/matches`), since the plugin no longer sends them; hosting a new game with a passphrase another game already uses now fails without handing off the game you currently host.
- RFL: the plugin now reports only its own player. Each player's contacts carry a tile and who held the handegg, and two players' matching contacts (same world and floor, within 2 tiles and 1.2 s) become one collision; anonymous sightings from other players count as witnesses, and a collision where one side held the handegg and the other didn't is marked carrier-confirmed. Match players are the players who reported, unpaired contacts show only as an "unconfirmed" count, and nearby-player lists, corroboration counts and the non-member flag are gone. Old clients that still name other players are rejected.
- RFL: rfl.gg can read hosted games — `GET /plugins/rfl/games/history` lists the newest 50 games in any state (ended included), and `GET /plugins/rfl/games/:id/audit` returns one game's teams (with Referees), full roster, the collisions filed under it (carrier confirmed, witnesses), its unconfirmed contact count, and each player's plugin snapshots, toggles and features off during the game. The plugin-polled `GET /plugins/rfl/games/:id` is unchanged.
- Ref games: refs can set the game's Head Ref, Line Ref, Field Refs, Warnings and Additional Notes (`setInfo`); they are kept in the game's `state_json` with everything else.
- Dev login: a failed run now says plainly whether its session was removed, a rejected token no longer blames the secret outright, and a token that can't be signed no longer leaves a session behind.

## 2.19.1 — 2026-10-16

- WOM load: the seasonal analytics and clan XP race crons are off (both still run from their staff buttons). Attendance name sync now reads the clan's WOM name-change feed once a day, usually one request, instead of every member's name history every minute; the staff scan uses the same feed.

## 2.19.0 — 2026-09-18

- The bronzeman surface can now be written to: a service-key route enters or withdraws a single item, crediting the account the database already knows, so a card held in the TCG can be turned into a real in-game unlock.
- Added a read-only bronzeman surface for mintingcoin.itai.gg: unlocked items, group members and rules from the bronzeman Firebase database, plus the account's OSRS TCG album proxied and cached on the card site's own poll cadence.
- The clan XP race now records when it finished. Once every tracked skill is capped the race reports a `completed` status with an end date, and the payload carries the per-skill and clan-wide totals the end screen needs. Configuring a new race clears the previous end date.

## 2.17.2 — 2026-08-17

- Plugin team roster sync: the RuneLite plugin can now read staff-assigned seasonal teams from `GET /plugins/seasonal/teams`, and staff can publish the roster from the seasonal event tooling. Up to 10 teams, matching what the plugin can actually display.
- Setting seasonal visibility to admiral-only now actually locks the seasonal page for general members after the event has ended. Previously an ended event handed access to every signed-in user and the admiral setting did nothing.
- Seasonal team staff can now load the clan member list in the staff team picker instead of typing RSNs by hand. The member list read now allows the same permission the roster write already did, so it returns the full active clan member record (Discord ID, rank, join date, notes) to seasonal staff.
- Removed the `/widget/*` heartbeat endpoints, which had been returning errors rather than working since the retired widget CDN went away. No caller remained.

## 2.15.9 — 2026-08-15

- Plugin catalog (`GET /plugins/seasonal`) now includes `item_id` / `itemId` on each row so clients can load OSRS icons without name search. Existing catalog rows are backfilled from the seed map.

## 2.15.8 — 2026-08-15

- Staff can delete a rejected inbox drop (R2 screenshot + D1 row) or purge every rejected drop.

## 2.15.7 — 2026-08-15

- Inbox rows store the plugin payload (RSN, clan, item id/name, date, time, EventPassphrase) and staff can fetch the screenshot from R2 via `GET /clan/drop-inbox/:id/screenshot`.

## 2.15.6 — 2026-08-15

- Inbox and plugin APIs accept **Seasonal Event ID** / **Seasonal Event Passphrase** as the names for the event key and overlay/auth phrase. Old `plugin_keyword` / `passphrase` fields still work. Public catalog GET publishes the ID only, not the passphrase.

## 2.15.5 — 2026-08-15

- Staging plugin catalog and drop submit are available on the website gateway (`/plugins/*`), so Event List can point at `https://dev-api.yumekui.sh`.

## 2.15.4 — 2026-08-15

- Enable/Disable shown writes the drop catalog in one batched D1 update instead of one statement per row.

## 2.15.3 — 2026-08-15

- Plugin and website drop submit use the D1 catalog and standalone inbox config. The Titans sheet is no longer a live catalog or passphrase source.

## 2.15.2 — 2026-08-15

- Staff can manage the live notable-drop catalog in D1 (import from the Titans sheet, add items, toggle on/off). Plugin and website submits only accept enabled items.
- Inbox rows now store the event id from the catalog that accepted the drop.

## 2.15.1 — 2026-08-15

- Added Seasonal Team (`seasonal_team` / `is_seasonal_team_member`) for drop inbox and seasonal integration settings.

## 2.15.0 — 2026-08-15

- Notable drops from the plugin and website write D1 inbox first; Discord/sheet relay is optional and no longer required for a successful submit.
- Plugin catalog/submit stay available after an event ends, as long as a catalog exists (no more 409 on ended).
- Staff review APIs: `GET/PATCH /clan/drop-inbox` (events team). Events can later claim approved rows in their time window that match the catalog.

## 2.14.0 — 2026-08-15

- Public Iron Forged API on `https://api.ironforged.gg` (catalog, health, plugin feeds). Website auth/admin/clan stay on yumekui/emuy.
- `GET /plugins/events` serves a stable clan-event JSON feed for RuneLite and other external clients.
- Plugins can read the active seasonal catalog (`GET /plugins/seasonal`) and submit drops + screenshots + extra data (`POST /plugins/seasonal/drops`) with the event passphrase.
- Dropped Titan Trials from the seasonal API (no `for_titan_trial` flag, no `titan_trials` sheet read) so the next event is not tied to that mode.

## 2.13.4 — 2026-08-15

- Sesh calendar worker can resolve each event host Discord ID against the cached Iron Forged / clan / users tables and write the RSN.

## 2.13.3 — 2026-08-15

- Clan Skills cron now uses the same stepped aggregation as the admin Sync button, so the published snapshot actually refreshes.

## 2.13.2 — 2026-08-15

- Sesh calendar sheet writes no longer wipe the Active tab if Google is slow or the sync times out.

## 2.13.1 — 2026-08-14

- Sesh calendar hosts resolve to clan / Iron Forged RSN instead of Discord ID when syncing the Google Sheet.

## 2.13.0 — 2026-08-14

- Admin Iron Forged sync endpoints and live profile refresh from Iron Forged.

## 2.12.1 — 2026-08-12

- Allowlist event parser client audit actions.

## 2.12.0 — 2026-08-12

- Uploadable Clan Skills GLB model; displayName lint fix.

## 2.11.0 — 2026-08-12

- Configurable XP-race `displayName` for Clan Skills UI.

## 2.10.11 — 2026-08-12

- Rename Max Ironforged → John Ironforged in docs/CI copy.

## 2.10.10 — 2026-08-11

- Align Vitest 3.2 with pool-workers so `npm ci` peer range resolves.

## 2.10.9 — 2026-08-11

- CI: multi-DB backups, post-deploy health probe, Pages probes, coverage floor, Dependabot.

## 2.10.8 — 2026-08-11

- Bump GitHub Actions to v7 (Node 20 runner warnings).

## 2.10.7 — 2026-08-11

- Quiet CI Node 20 deprecation warnings (Node 22 + Actions v5).

## 2.10.6 — 2026-08-11

- Add ESLint, library coverage reports, and CI static-analysis job.

## 2.10.5 — 2026-08-11

- Tighten admiral+ RBAC to rank-only; split CI into lib/route jobs.

## 2.10.4 — 2026-08-11

- Make CI/deploy tests verbose; document health/backup runs.

## 2.10.3 — 2026-08-11

- Remove deprecated emuy-pages from ops catalogs.

## 2.10.2 — 2026-08-11

- Gate deploys on Vitest; cover multi-bucket R2 helpers.

## 2.10.1 — 2026-08-11

- Point R2 public hosts at yumekui.sh image domains.

## 2.10.0 — 2026-08-11

- Expose multi-bucket R2 and Firebase point-config for yumekui.
- Harden John/Max Ironforged XP race counted freeze and visibility APIs; audit config/sync filters.

## 2.6.x — 2026-07-30 … 2026-08-08 _(era)_

First sustained semver era after leaving `0.0.0`.

- Clan Skills XP race API (paced WOM aggregation, cron cache, admin sync progress, XP scale).
- yumekui Phase 1/2 APIs: read-only D1 browser, R2/suggestions/Firebase admin, Actions/Pages/token probes.
- GitHub OAuth for yumekui; link GitHub→Discord super-admin on staging.
- Drop unused seasonal D1 damage-engine tables/routes and legacy event_tracking clutter.
- Fix `activity_logs` timestamp column for audit queries.

## 2.x prelude — 2026-07-21 … 2026-07-29 _(era)_

Gateway cutover and post‑event seasonal Results support (version.json climbing through 2.6.x).

- Seasonal Breakdown analytics (async compute, WOM pacing, configurable window).
- Iron Forged D1 mirror cron (members, scores, breakdowns, ingots); IF as clan-points SoT.
- Dual-live `api.yumekui.sh` + isolated `dev-api.yumekui.sh` (separate D1/R2); drop itai.gg.
- Post-event Results reads; BOTW/SOTW on clan profile; per-member ingots sync; WOM timeouts.
- Event parser attendance writes for Events Team; seed staff RBAC.

## 0.6.0 — 2026-07-10 … 2026-07-20 _(pseudo)_

- Seasonal: submission audit log, RBAC hardening, drop `available_at` gate, sheet mirror cron, titan HP from scoreboard.
- Suggestion box endpoints + web-admin webhook config; RSN→Discord resolve; admin RSN sync to `clan_members`.
- Unified-gateway README; docs pass across auth/clan/admin routes.
- Admiral+ can read either team’s submissions; roster/sheet read performance hardening.

## 0.5.0 — 2026-05-22 … 2026-06-28 _(pseudo)_

- Enforce seasonal visibility scope on read endpoints server-side.
- Consolidate gateway APIs and seasonal sheet-first reads.
- Sesh calendar resync proxy; resolve event hosts from users DB.

## 0.4.0 — 2026-03-13 … 2026-03-14 _(pseudo)_

- Modular routes refactor.
- Seasonal event Phase 1/2 backend (tables, gameplay, ingest key, sheet import, screenshot feed).
- Sheet-first seasonal state, health/webhook tests, roster + team submissions from sheet calculations.
- Plugin passphrase identity path; rank/image URL host preferences.

## 0.3.0 — 2026-02-14 … 2026-02-27 _(pseudo)_

- Bearer token auth alongside cookies.
- Clan member, point config, and ranking endpoints; profile caching.
- Rank system, rolling 30-day XP, competitions, custom rank icons, sailing; WOM failure graceful handling.
- Point-config fixes (Royal Titans, Mimic, Brutus, GOTR, Spindel, flooring).

## 0.2.0 — 2025-12-11 … 2026-01-07 _(pseudo)_

- Tile Events API (progression, join/leave, Google Sheets sync, screenshot verification, R2 images, OCR/AI assist).
- Attendance: bulk rename, host field/filters, Sesh author map.
- Full RBAC (roles, permissions, user-role management); unify users tables; event_participant auto-assign.
- Rate limiting for tile submissions; ironforged-events CORS + auto-registration.

## 0.1.0 — 2025-05-21 … 2025-12-10 _(pseudo)_

- Initial Cloudflare Worker scaffold.
- DevOps: CI/CD, backups, health checks, staging env, Docsify docs with Discord OAuth.
- CDN proxy for yume-tools widgets (nav-bar, cruddy panel, how-to, infographic maker).
- Multi-domain auth (`api.emuy.gg`); JWT signing, CORS restriction, rate limiting.
- Admin secrets storage, CF deployments endpoint, widget heartbeats, Sesh Calendar Worker hooks.
