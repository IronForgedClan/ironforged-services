# Clan Skills (archived)

Clan Skills, shown on the site as "John Ironforged", was a clan XP race. The clan "maxed" one
shared character by summing each member's skill XP gained since a start time staff set. XP past
99 in a skill counted for nothing, and the top combined contributor named the next race. Staff
ran the sync by hand from the page; no cron drove it.

The owner archived it on 2026-09-25. On 2026-12-06 the code moved here out of `src/`, so it is no
longer bundled, linted, formatted or tested. The site's pages are archived the same way in
`ironforged-pages` under `archive/clan-skills/`.

## Files

Paths below mirror where each file lived, relative to the repo root.

| File | What it was |
|---|---|
| `src/routes/clan/xpRace.js` | The routes below |
| `src/lib/clanXpRace.js` | Race config, the staged WOM sync, the counted-XP merge, the published snapshot |
| `src/lib/clanXpRaceModel.js` | The custom character `.glb` in R2 (`clan-skills/character-model.glb`) and its metadata in `clan_app_config` (key `clan_xp_race::model`) |
| `src/lib/osrsExperience.js` | XP table maths (level from XP, progress to next level); only the race used it |
| `src/lib/clanXpRace*.test.js` | Unit tests for the merge maths, display name, end detection and model upload checks |
| `test/xp-race-rbac.spec.js` | Worker test: the staff routes need admiral+ rank |

## Routes it served

"Admiral+" is `viewerHasAdmiralPlusAccess` from `src/lib/staffRank.js`.

| Method | Path | Guard |
|---|---|---|
| GET | `/clan/xp-race/visibility` | signed in |
| GET | `/clan/xp-race/model` | public |
| POST | `/clan/xp-race/model` | admiral+ |
| DELETE | `/clan/xp-race/model` | admiral+ |
| GET | `/clan/xp-race/config` | admiral+ |
| PUT | `/clan/xp-race/config` | admiral+ |
| GET | `/clan/xp-race` | signed in; also admiral+ while the visibility scope is `admiral` |
| POST | `/clan/xp-race/sync-tick` | admiral+ |

These now answer 404.

## Tables it used (EVENT_TRACK_DB)

`clan_xp_race_config`, `clan_xp_race_member_xp` (with index `idx_clan_xp_race_member_xp_start`)
and `clan_xp_race_bulk_staging`, plus `clan_app_config` rows whose key starts with
`clan_xp_race::`. The tables were not dropped; the Worker just stops creating them. The schema
as it stood in `src/db/init.js`, verbatim:

```js
/**
 * Creates the Clan Skills XP race tables. lib/clanXpRace.js and routes/clan/xpRace.js call it
 * before every read and write.
 *
 * @param {D1Database} db - The EVENT_TRACK_DB binding.
 * @returns {Promise<void>}
 */
export async function createXpRaceTables(db) {
  // The single race: start time, XP scale, who may see it and the name it is shown under.
  // `ended_at` is when the sync saw the race finish, not when the last XP was earned.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_xp_race_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        start_at TEXT NOT NULL,
        xp_scale REAL NOT NULL DEFAULT 1,
        visibility_scope TEXT NOT NULL DEFAULT 'admiral',
        display_name TEXT NOT NULL DEFAULT 'John Ironforged',
        ended_at TEXT,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_by TEXT
      )`,
    )
    .run();
  await addColumn(db, 'clan_xp_race_config', 'xp_scale REAL NOT NULL DEFAULT 1');
  await addColumn(db, 'clan_xp_race_config', `visibility_scope TEXT NOT NULL DEFAULT 'admiral'`);
  await addColumn(
    db,
    'clan_xp_race_config',
    `display_name TEXT NOT NULL DEFAULT 'John Ironforged'`,
  );
  await addColumn(db, 'clan_xp_race_config', 'ended_at TEXT');

  // Each member's skill XP gained since the race start, filled by the staff sync step
  // (runXpRaceSyncStep); GET /clan/xp-race reads only the published snapshot.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_xp_race_member_xp (
        rsn_key TEXT NOT NULL,
        start_at TEXT NOT NULL,
        rsn TEXT NOT NULL,
        skills_json TEXT NOT NULL,
        counted_skills_json TEXT NOT NULL DEFAULT '{}',
        fetched_at TEXT NOT NULL,
        PRIMARY KEY (rsn_key, start_at)
      )`,
    )
    .run();
  await addColumn(db, 'clan_xp_race_member_xp', `counted_skills_json TEXT NOT NULL DEFAULT '{}'`);
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_clan_xp_race_member_xp_start ON clan_xp_race_member_xp(start_at)`,
    )
    .run();

  // Bulk WOM gains held between sync steps before they are merged into clan_xp_race_member_xp.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_xp_race_bulk_staging (
        rsn_key TEXT PRIMARY KEY,
        start_at TEXT NOT NULL,
        rsn TEXT NOT NULL,
        skills_json TEXT NOT NULL
      )`,
    )
    .run();
}
```

`initClanTables` in the same file called it, right after `await createForgeHeatTables(db);`:

```js
  // --- Clan Skills XP race ---
  await createXpRaceTables(db);
```

## Restoring it

1. Move the files back: `git mv archive/clan-skills/src/lib/* src/lib/`,
   `git mv archive/clan-skills/src/routes/clan/xpRace.js src/routes/clan/`,
   `git mv archive/clan-skills/test/xp-race-rbac.spec.js test/`.
2. Paste `createXpRaceTables` above back into `src/db/init.js` after `createForgeHeatTables`,
   and its call back into `initClanTables`. The archived files import it from there.
3. Re-add the dispatcher entry in `src/routes/clan/index.js`. The import:

   ```js
   import { handleXpRaceRoutes } from './xpRace.js';
   ```

   and the last link of the chain at the end of `handleClanRoutes`, after `handleProfileRoutes`:

   ```js
       (await handleProfileRoutes(request, env, url)) ??
       (await handleXpRaceRoutes(request, env, url))
   ```

4. The sync calls Wise Old Man (`/groups/:id`, the group hiscores and bulk gains, through
   `src/lib/wom.js`). Restoring it brings those calls back, so it needs the request-budget
   estimate and the owner's go-ahead first.
5. Restore the site pages from `ironforged-pages` `archive/clan-skills/`.
