/**
 * Seasonal sign-ups: individual sign-ups plus player-made groups of up to 5, with eligibility and
 * group rules. routes/seasonalSignups.js and the clan router enforce the sign-up window
 * (signupWindow); the Iron Forged mirror cron prunes departed members.
 */

import { normalizeRsnKey } from './ironforgedApi.js';

const httpError = (message, status = 400) => Object.assign(new Error(message), { status });

const GROUP_MAX = 5;
const DEFAULT_COST = 50000;
const CONFIRMED = `state IN ('leader','accepted')`;
const nowIso = () => new Date().toISOString();
const costOf = (event) => event.entry_cost_ingots ?? DEFAULT_COST;

export function signupWindow(event, now = Date.now()) {
  const open = Date.parse(event?.signups_open_at);
  if (Number.isNaN(open) || now < open) return 'before';
  const close = Date.parse(event.signups_close_at);
  return !Number.isNaN(close) && now >= close ? 'closed' : 'open';
}

const ROSTER_COLS =
  'discord_id, nickname AS rsn, rsn_key, rank, joined_date, is_banned, is_blacklisted';

/** Most recently synced roster row for a Discord login or an RSN (matched loosely via rsn_key). */
async function resolveRosterRow(db, { discordId, rsn } = {}) {
  const [col, val] = discordId
    ? ['discord_id', String(discordId)]
    : ['rsn_key', normalizeRsnKey(rsn)];
  if (!val) return null;
  return db
    .prepare(
      `SELECT ${ROSTER_COLS} FROM ironforged_members WHERE ${col} = ? ORDER BY synced_at DESC LIMIT 1`,
    )
    .bind(val)
    .first();
}

function checkEligible(row, event) {
  if (!row) return { ok: false, reason: 'not on the Iron Forged roster', joinDateUnknown: false };
  const joined = Date.parse(row.joined_date || '');
  const joinDateUnknown = Number.isNaN(joined);
  if (row.is_banned) return { ok: false, reason: 'banned from the clan', joinDateUnknown };
  if (row.is_blacklisted) return { ok: false, reason: 'blacklisted', joinDateUnknown };
  const open = Date.parse(event.signups_open_at);
  if (!joinDateUnknown && !Number.isNaN(open) && joined > open) {
    return { ok: false, reason: 'joined the clan after sign-ups opened', joinDateUnknown };
  }
  return { ok: true, joinDateUnknown };
}

const getSignup = (db, event, discordId) =>
  db
    .prepare('SELECT * FROM seasonal_signups WHERE event_id = ? AND discord_id = ?')
    .bind(event.id, String(discordId))
    .first();

async function requireSignup(db, event, discordId) {
  const s = await getSignup(db, event, discordId);
  if (!s) throw httpError('Sign up first', 403);
  return s;
}

/** The player's leader/accepted row in this event, if any. */
const confirmedRow = (db, event, rsnKey) =>
  db
    .prepare(
      `SELECT * FROM seasonal_signup_members WHERE event_id = ? AND rsn_key = ? AND ${CONFIRMED}`,
    )
    .bind(event.id, rsnKey)
    .first();

async function requireGroup(db, event, groupId) {
  const g = await db
    .prepare('SELECT * FROM seasonal_signup_groups WHERE id = ? AND event_id = ?')
    .bind(groupId, event.id)
    .first();
  if (!g) throw httpError('Group not found', 404);
  return g;
}

const countIn = async (db, groupId, states) =>
  (
    await db
      .prepare(
        `SELECT COUNT(*) AS n FROM seasonal_signup_members WHERE group_id = ? AND state IN (${states})`,
      )
      .bind(groupId)
      .first()
  ).n;

export async function signUp(db, event, discordId) {
  const row = await resolveRosterRow(db, { discordId });
  const elig = checkEligible(row, event);
  if (!elig.ok) throw httpError(`You can't sign up: ${elig.reason}`, 403);
  const res = await db
    .prepare(
      'INSERT INTO seasonal_signups (event_id, discord_id, rsn, rsn_key, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
    )
    .bind(event.id, String(discordId), row.rsn, row.rsn_key, nowIso())
    .run();
  if (!res.meta.changes) throw httpError('You are already signed up', 409);
}

const deleteGroupStmts = (db, event, groupId) => [
  db
    .prepare('DELETE FROM seasonal_signup_members WHERE group_id = ? AND event_id = ?')
    .bind(groupId, event.id),
  db
    .prepare('DELETE FROM seasonal_signup_groups WHERE id = ? AND event_id = ?')
    .bind(groupId, event.id),
];

/**
 * Statements that take a signed-up player out of the event. A leader's group passes to the next accepted
 * member in invite order; with nobody accepted it disbands. Their other group rows (any state) go.
 */
async function leaveEventStmts(db, event, signup) {
  const own = await confirmedRow(db, event, signup.rsn_key);
  const stmts = [];
  if (own?.state === 'leader') {
    const next = await db
      .prepare(
        `SELECT m.rsn_key, s.discord_id FROM seasonal_signup_members m
         JOIN seasonal_signups s ON s.event_id = m.event_id AND s.rsn_key = m.rsn_key
         WHERE m.group_id = ? AND m.state = 'accepted' ORDER BY m.invited_at, m.rowid LIMIT 1`,
      )
      .bind(own.group_id)
      .first();
    if (next) {
      stmts.push(
        db
          .prepare(
            `UPDATE seasonal_signup_members SET state = 'leader' WHERE group_id = ? AND rsn_key = ?`,
          )
          .bind(own.group_id, next.rsn_key),
        db
          .prepare('UPDATE seasonal_signup_groups SET leader_discord_id = ? WHERE id = ?')
          .bind(next.discord_id, own.group_id),
      );
    } else {
      stmts.push(...deleteGroupStmts(db, event, own.group_id));
    }
  }
  stmts.push(
    db
      .prepare('DELETE FROM seasonal_signup_members WHERE event_id = ? AND rsn_key = ?')
      .bind(event.id, signup.rsn_key),
    db
      .prepare('DELETE FROM seasonal_signups WHERE event_id = ? AND discord_id = ?')
      .bind(event.id, signup.discord_id),
  );
  return stmts;
}

/** Leaves the event (player or staff). See leaveEventStmts for what happens to a group they lead. */
export async function withdraw(db, event, discordId) {
  const s = await requireSignup(db, event, discordId);
  await db.batch(await leaveEventStmts(db, event, s));
}

/**
 * While sign-ups are open, removes sign-ups whose player is no longer on the Iron Forged roster (left or was
 * removed from the clan) or is banned/blacklisted, the same way a withdraw does, and drops pending invites
 * to players who left. Run after a complete roster sync; an empty roster is treated as a failed sync.
 *
 * @returns {Promise<Array<{ rsn: string, discord_id: string }>>} The sign-ups removed.
 */
export async function pruneDepartedSignups(db, event, now = Date.now()) {
  if (signupWindow(event, now) !== 'open') return [];
  if (!(await db.prepare('SELECT 1 FROM ironforged_members LIMIT 1').first())) return [];
  const { results } = await db
    .prepare(
      `WITH r AS (
         SELECT discord_id, is_banned, is_blacklisted, ROW_NUMBER() OVER (PARTITION BY discord_id ORDER BY synced_at DESC) AS rn
         FROM ironforged_members WHERE discord_id IN (SELECT discord_id FROM seasonal_signups WHERE event_id = ?1))
       SELECT s.discord_id, s.rsn, s.rsn_key FROM seasonal_signups s LEFT JOIN r ON r.discord_id = s.discord_id AND r.rn = 1
       WHERE s.event_id = ?1 AND (r.discord_id IS NULL OR r.is_banned OR r.is_blacklisted) ORDER BY s.created_at`,
    )
    .bind(event.id)
    .all();
  // One at a time: a leader's handover must see the group as the previous removal left it.
  for (const s of results) await db.batch(await leaveEventStmts(db, event, s));
  await db
    .prepare(
      `DELETE FROM seasonal_signup_members WHERE event_id = ? AND state = 'pending'
       AND rsn_key NOT IN (SELECT rsn_key FROM ironforged_members WHERE rsn_key IS NOT NULL)`,
    )
    .bind(event.id)
    .run();
  return results.map((s) => ({ rsn: s.rsn, discord_id: s.discord_id }));
}

/** Leader invites an RSN; the leader's group is created on the first invite. */
export async function invite(db, event, leaderDiscordId, rsn) {
  const leader = await requireSignup(db, event, leaderDiscordId);
  const target = await resolveRosterRow(db, { rsn });
  const name = target?.rsn || String(rsn || '').trim();
  if (!target) throw httpError(`${name} is not on the Iron Forged roster`, 404);
  const elig = checkEligible(target, event);
  if (!elig.ok) throw httpError(`${name} can't sign up: ${elig.reason}`, 409);
  if (!target.discord_id)
    throw httpError(`${name} can't sign up: no Discord account linked on the roster`, 409);
  if (target.rsn_key === leader.rsn_key) throw httpError("You can't invite yourself");

  const own = await confirmedRow(db, event, leader.rsn_key);
  if (own && own.state !== 'leader')
    throw httpError("You're already in another group; leave it to start your own", 409);
  if (await confirmedRow(db, event, target.rsn_key))
    throw httpError(`${name} is already in another group`, 409);

  const groupId = own?.group_id || crypto.randomUUID();
  const existing =
    own &&
    (await db
      .prepare('SELECT state FROM seasonal_signup_members WHERE group_id = ? AND rsn_key = ?')
      .bind(groupId, target.rsn_key)
      .first());
  if (existing?.state === 'declined')
    throw httpError(`${name} declined — remove them first to invite again`, 409);
  if (existing) throw httpError(`${name} is already invited`, 409);
  const at = nowIso();
  const stmts = own
    ? []
    : [
        // Guarded so a concurrent first invite (or an accept elsewhere) can't make a second group for this leader.
        db
          .prepare(
            `INSERT INTO seasonal_signup_groups (id, event_id, leader_discord_id, created_at)
             SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM seasonal_signup_members WHERE event_id = ? AND rsn_key = ? AND ${CONFIRMED})`,
          )
          .bind(groupId, event.id, leader.discord_id, at, event.id, leader.rsn_key),
        db
          .prepare(
            `INSERT INTO seasonal_signup_members (group_id, event_id, rsn_key, rsn, state, invited_at, answered_at)
             SELECT ?, ?, ?, ?, 'leader', ?, ? WHERE EXISTS (SELECT 1 FROM seasonal_signup_groups WHERE id = ?)`,
          )
          .bind(groupId, event.id, leader.rsn_key, leader.rsn, at, at, groupId),
      ];
  // Cap and "confirmed elsewhere" are checked in the same statement as the write.
  stmts.push(
    db
      .prepare(
        `INSERT INTO seasonal_signup_members (group_id, event_id, rsn_key, rsn, state, invited_at)
         SELECT ?, ?, ?, ?, 'pending', ?
         WHERE EXISTS (SELECT 1 FROM seasonal_signup_groups WHERE id = ?)
           AND (SELECT COUNT(*) FROM seasonal_signup_members WHERE group_id = ? AND state IN ('leader','accepted','pending')) < ${GROUP_MAX}
           AND NOT EXISTS (SELECT 1 FROM seasonal_signup_members WHERE event_id = ? AND rsn_key = ? AND ${CONFIRMED})
         ON CONFLICT DO NOTHING`,
      )
      .bind(
        groupId,
        event.id,
        target.rsn_key,
        target.rsn,
        at,
        groupId,
        groupId,
        event.id,
        target.rsn_key,
      ),
  );
  const results = await db.batch(stmts);
  if (results.at(-1).meta.changes) return { group_id: groupId };
  if (await confirmedRow(db, event, target.rsn_key))
    throw httpError(`${name} is already in another group`, 409);
  if ((await countIn(db, groupId, `'leader','accepted','pending'`)) >= GROUP_MAX) {
    throw httpError(`Your group is full (${GROUP_MAX} including you)`, 409);
  }
  throw httpError('Your group changed while inviting; try again', 409);
}

/** Moves a pending (or new) row to accepted under the cap, and cancels the player's other pending invites. */
async function confirmInto(db, event, groupId, player, { upsert }) {
  const at = nowIso();
  const guard = `(SELECT COUNT(*) FROM seasonal_signup_members WHERE group_id = ? AND ${CONFIRMED}) < ${GROUP_MAX}
    AND NOT EXISTS (SELECT 1 FROM seasonal_signup_members WHERE event_id = ? AND rsn_key = ? AND ${CONFIRMED})`;
  const write = upsert
    ? db
        .prepare(
          `INSERT INTO seasonal_signup_members (group_id, event_id, rsn_key, rsn, state, invited_at, answered_at)
           SELECT ?, ?, ?, ?, 'accepted', ?, ? WHERE EXISTS (SELECT 1 FROM seasonal_signup_groups WHERE id = ?) AND ${guard}
           ON CONFLICT (group_id, rsn_key) DO UPDATE SET state = 'accepted', answered_at = excluded.answered_at`,
        )
        .bind(
          groupId,
          event.id,
          player.rsn_key,
          player.rsn,
          at,
          at,
          groupId,
          groupId,
          event.id,
          player.rsn_key,
        )
    : db
        .prepare(
          `UPDATE seasonal_signup_members SET state = 'accepted', answered_at = ?
           WHERE group_id = ? AND rsn_key = ? AND state = 'pending' AND ${guard}`,
        )
        .bind(at, groupId, player.rsn_key, groupId, event.id, player.rsn_key);
  const [res] = await db.batch([
    write,
    db
      .prepare(
        `DELETE FROM seasonal_signup_members WHERE event_id = ? AND rsn_key = ? AND state = 'pending' AND group_id != ?
         AND EXISTS (SELECT 1 FROM seasonal_signup_members WHERE group_id = ? AND rsn_key = ? AND state = 'accepted')`,
      )
      .bind(event.id, player.rsn_key, groupId, groupId, player.rsn_key),
  ]);
  if (res.meta.changes) return;
  await requireGroup(db, event, groupId);
  if (await confirmedRow(db, event, player.rsn_key))
    throw httpError(`${player.rsn} is already in another group`, 409);
  if ((await countIn(db, groupId, `'leader','accepted'`)) >= GROUP_MAX)
    throw httpError('That group is full', 409);
  throw httpError('Invite not found', 404);
}

export async function answerInvite(db, event, discordId, groupId, accept) {
  const s = await requireSignup(db, event, discordId);
  const row = await db
    .prepare(
      `SELECT 1 FROM seasonal_signup_members WHERE group_id = ? AND event_id = ? AND rsn_key = ? AND state = 'pending'`,
    )
    .bind(groupId, event.id, s.rsn_key)
    .first();
  if (!row) throw httpError('Invite not found', 404);
  if (!accept) {
    await db
      .prepare(
        `UPDATE seasonal_signup_members SET state = 'declined', answered_at = ? WHERE group_id = ? AND rsn_key = ? AND state = 'pending'`,
      )
      .bind(nowIso(), groupId, s.rsn_key)
      .run();
    return;
  }
  const own = await confirmedRow(db, event, s.rsn_key);
  if (own?.state === 'leader')
    throw httpError('You lead a group; disband it before joining another', 409);
  if (own) throw httpError("You're already in a group; leave it first", 409);
  await confirmInto(db, event, groupId, s, { upsert: false });
}

/** Removes an invitee or member (not the leader; disband for that). */
export async function removeMember(db, event, groupId, rsnKey) {
  await requireGroup(db, event, groupId);
  const res = await db
    .prepare(
      `DELETE FROM seasonal_signup_members WHERE group_id = ? AND event_id = ? AND rsn_key = ? AND state != 'leader'`,
    )
    .bind(groupId, event.id, normalizeRsnKey(rsnKey))
    .run();
  if (!res.meta.changes)
    throw httpError('Not in this group (or is its leader; disband instead)', 404);
}

export async function disbandGroup(db, event, groupId) {
  await requireGroup(db, event, groupId);
  await db.batch(deleteGroupStmts(db, event, groupId));
}

export async function leaveGroup(db, event, discordId) {
  const s = await requireSignup(db, event, discordId);
  const own = await confirmedRow(db, event, s.rsn_key);
  if (!own) throw httpError("You're not in a group", 404);
  if (own.state === 'leader') throw httpError('You lead this group; disband it instead', 409);
  await db
    .prepare('DELETE FROM seasonal_signup_members WHERE group_id = ? AND rsn_key = ?')
    .bind(own.group_id, s.rsn_key)
    .run();
}

/** Staff: put a signed-up player straight into a group as accepted. Same eligibility and caps. */
export async function staffAddToGroup(db, event, groupId, rsnKey) {
  await requireGroup(db, event, groupId);
  const key = normalizeRsnKey(rsnKey);
  const s = await db
    .prepare('SELECT * FROM seasonal_signups WHERE event_id = ? AND rsn_key = ?')
    .bind(event.id, key)
    .first();
  if (!s) throw httpError(`${rsnKey} is not signed up`, 404);
  const elig = checkEligible(await resolveRosterRow(db, { discordId: s.discord_id }), event);
  if (!elig.ok) throw httpError(`${s.rsn} can't sign up: ${elig.reason}`, 409);
  await confirmInto(db, event, groupId, s, { upsert: true });
}

// --- read models ---

const MEMBER_ORDER = `ORDER BY (m.state = 'leader') DESC, m.invited_at, m.rowid`;

/**
 * Members per group id, with 'not_signed_up' for a pending invitee who has no sign-up row.
 * Pass `cost` to add each member's latest `ingots` (null when unknown) and `can_pay`; only the
 * player-facing status does, so balances never reach the report or roster routes.
 */
async function membersByGroup(db, event, groupIds, cost) {
  const out = new Map(groupIds.map((id) => [id, []]));
  if (!groupIds.length) return out;
  const { results } = await db
    .prepare(
      `SELECT m.group_id, m.rsn, CASE WHEN m.state = 'pending' AND s.discord_id IS NULL THEN 'not_signed_up' ELSE m.state END AS state,
              (SELECT i.ingots FROM ironforged_ingots i
                WHERE i.discord_id = (SELECT r.discord_id FROM ironforged_members r WHERE r.rsn_key = m.rsn_key ORDER BY r.synced_at DESC LIMIT 1)
                ORDER BY i.synced_at DESC LIMIT 1) AS ingots
       FROM seasonal_signup_members m LEFT JOIN seasonal_signups s ON s.event_id = m.event_id AND s.rsn_key = m.rsn_key
       WHERE m.event_id = ? AND m.group_id IN (${groupIds.map(() => '?').join(',')}) ${MEMBER_ORDER}`,
    )
    .bind(event.id, ...groupIds)
    .all();
  for (const r of results) {
    const member = { rsn: r.rsn, state: r.state };
    if (cost != null)
      Object.assign(member, {
        ingots: r.ingots ?? null,
        can_pay: r.ingots != null && r.ingots >= cost,
      });
    out.get(r.group_id).push(member);
  }
  return out;
}

const leaderRsn = (members) => members.find((m) => m.state === 'leader')?.rsn ?? null;

export async function getMyStatus(db, event, discordId) {
  const [row, signup, ing] = await Promise.all([
    resolveRosterRow(db, { discordId }),
    getSignup(db, event, discordId),
    db
      .prepare(
        'SELECT ingots, synced_at FROM ironforged_ingots WHERE discord_id = ? ORDER BY synced_at DESC LIMIT 1',
      )
      .bind(String(discordId))
      .first(),
  ]);
  const elig = checkEligible(row, event);
  const status = {
    eligible: elig.ok,
    ...(elig.reason ? { reason: elig.reason } : {}),
    signed_up_at: signup?.created_at ?? null,
    ingots: ing?.ingots ?? null,
    ingots_synced_at: ing?.synced_at ?? null,
    cost: costOf(event),
    group: null,
    invites: [],
  };
  const rsnKey = signup?.rsn_key || row?.rsn_key;
  if (!rsnKey) return status;
  const own = await confirmedRow(db, event, rsnKey);
  const pending = signup
    ? (
        await db
          .prepare(
            `SELECT group_id FROM seasonal_signup_members WHERE event_id = ? AND rsn_key = ? AND state = 'pending' ORDER BY invited_at`,
          )
          .bind(event.id, rsnKey)
          .all()
      ).results.map((r) => r.group_id)
    : [];
  const members = await membersByGroup(
    db,
    event,
    [...(own ? [own.group_id] : []), ...pending],
    status.cost,
  );
  if (own)
    status.group = {
      id: own.group_id,
      is_leader: own.state === 'leader',
      members: members.get(own.group_id),
    };
  status.invites = pending.map((id) => ({
    group_id: id,
    leader_rsn: leaderRsn(members.get(id)),
    members: members.get(id),
  }));
  return status;
}

export async function getReport(db, event) {
  const cost = costOf(event);
  const [{ results: signups }, { results: groups }] = await db.batch([
    db
      .prepare(
        `WITH roster AS (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY discord_id ORDER BY synced_at DESC) AS rn FROM ironforged_members
           WHERE discord_id IN (SELECT discord_id FROM seasonal_signups WHERE event_id = ?1)),
         ing AS (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY discord_id ORDER BY synced_at DESC) AS rn FROM ironforged_ingots
           WHERE discord_id IN (SELECT discord_id FROM seasonal_signups WHERE event_id = ?1))
         SELECT s.discord_id, s.rsn AS signup_rsn, s.created_at, r.nickname AS rsn, r.rsn_key, r.rank, r.joined_date,
                r.is_banned, r.is_blacklisted, r.discord_id AS roster_discord_id, i.ingots, i.synced_at AS ingots_synced_at,
                (SELECT m.group_id || '|' || m.state FROM seasonal_signup_members m WHERE m.event_id = ?1 AND m.rsn_key = s.rsn_key
                  ORDER BY (m.state IN ('leader','accepted')) DESC, (m.state = 'pending') DESC, m.invited_at LIMIT 1) AS grp
         FROM seasonal_signups s
         LEFT JOIN roster r ON r.discord_id = s.discord_id AND r.rn = 1
         LEFT JOIN ing i ON i.discord_id = s.discord_id AND i.rn = 1
         WHERE s.event_id = ?1 ORDER BY s.created_at`,
      )
      .bind(event.id),
    db
      .prepare('SELECT id FROM seasonal_signup_groups WHERE event_id = ? ORDER BY created_at')
      .bind(event.id),
  ]);
  const members = await membersByGroup(
    db,
    event,
    groups.map((g) => g.id),
  );
  return {
    event: { id: event.id, name: event.name },
    cost,
    signups: signups.map((r) => {
      const onRoster = r.roster_discord_id != null;
      const [groupId, groupState] = r.grp ? r.grp.split('|') : [null, null];
      return {
        rsn: r.rsn ?? r.signup_rsn,
        discord_id: r.discord_id,
        rank: r.rank ?? null,
        joined_date: r.joined_date ?? null,
        join_date_unknown: onRoster && Number.isNaN(Date.parse(r.joined_date || '')),
        ingots: r.ingots ?? null,
        ingots_synced_at: r.ingots_synced_at ?? null,
        can_pay: r.ingots != null && r.ingots >= cost,
        roster_problem: !onRoster
          ? 'not_on_roster'
          : r.is_banned
            ? 'banned'
            : r.is_blacklisted
              ? 'blacklisted'
              : null,
        group_id: groupId,
        group_state: groupState,
        signed_up_at: r.created_at,
      };
    }),
    groups: groups.map((g) => ({
      id: g.id,
      leader_rsn: leaderRsn(members.get(g.id)),
      members: members.get(g.id),
    })),
  };
}

/**
 * Invite typeahead: eligible roster players whose name contains `q` (loose RSN match), prefix matches
 * first, at most 8, each flagged with whether they've signed up. Fewer than 2 characters finds nothing.
 */
export async function searchRoster(db, event, q) {
  // `_` is already a space after normalising, so dropping `%` leaves no LIKE wildcards in the key.
  const key = normalizeRsnKey(q).split('%').join('');
  if (key.length < 2) return [];
  const { results } = await db
    .prepare(
      `SELECT ${ROSTER_COLS},
        EXISTS (SELECT 1 FROM seasonal_signups s WHERE s.event_id = ? AND s.discord_id = m.discord_id) AS signed_up
       FROM ironforged_members m
       WHERE rsn_key LIKE ? AND discord_id IS NOT NULL AND discord_id != ''
       ORDER BY synced_at DESC LIMIT 100`,
    )
    .bind(event.id, `%${key}%`)
    .all();
  const seen = new Set();
  return (results || [])
    .filter((r) => !seen.has(r.rsn_key) && seen.add(r.rsn_key) && checkEligible(r, event).ok)
    .sort(
      (a, b) =>
        Number(b.rsn_key.startsWith(key)) - Number(a.rsn_key.startsWith(key)) ||
        a.rsn_key.localeCompare(b.rsn_key),
    )
    .slice(0, 8)
    .map((r) => ({ rsn: r.rsn, signed_up: Boolean(r.signed_up) }));
}
