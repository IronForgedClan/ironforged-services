## Pending (unreleased)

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
- Provisioned the Ironforged Clan Cloudflare account: own D1 databases and R2 buckets, staging on dev-api.ironforged.dev, production route api.ironforged.dev configured (not deployed)
- Staging import script can take a separate read-only R2 token for the old buckets (`SOURCE_R2_CLOUDFLARE_API_TOKEN`)
- Clan feed: item icons load from the clan's own API
- Plugin events panel and staff events calendar load again (the API now points at the clan's sesh calendar worker)
- Staff: new read-only recruitment applicants list from the applicants Google Sheet's public CSV export (`GET /admin/recruitment/applicants`)
- Bot API keys expire (30, 90 or 365 days, default 90) and can be edited, renewed and assigned to a holder; the production Worker can also manage staging keys
