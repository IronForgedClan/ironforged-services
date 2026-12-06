/**
 * Seasonal event sign-ups under /clan/seasonal-event/signups, for the site's sign-up page. All need
 * sign-in; "Delve staff" is isDelveStaff (super admin, is_seasonal_team_member or admiral+).
 * - GET /me: any member; GET /roster: while sign-ups are open (staff any time)
 * - POST|DELETE /, POST /group/invites, POST /group/leave, POST /invites/:groupId: while sign-ups are open
 * - DELETE /group/members/:rsnKey, DELETE /group: while sign-ups are open, group leader only
 * - GET /report, POST /staff/sync-ingots, DELETE /staff/signups/:discordId, DELETE|POST /staff/groups/...: Delve staff
 */
import { json, error } from '../utils/response.js';
import { getAuthUser } from '../utils/auth.js';
import { auditUser } from '../lib/audit.js';
import { getActiveSeasonalEvent } from './clan/seasonalEvent.js';
import { isDelveStaff } from './delve.js';
import { prioritizeIngotSync } from '../lib/ironforgedMirror.js';
import {
  answerInvite,
  disbandGroup,
  getMyStatus,
  getReport,
  invite,
  leaveGroup,
  removeMember,
  searchRoster,
  signUp,
  signupWindow,
  staffAddToGroup,
  withdraw,
} from '../lib/seasonalSignups.js';

const BASE = '/clan/seasonal-event/signups';

export async function handleSeasonalSignupRoutes(request, env, url) {
  const { method } = request;
  const path = url.pathname.slice(BASE.length).replace(/\/$/, '');
  const seg = path.split('/').slice(1).map(decodeURIComponent);
  const is = (m, re) => method === m && re.test(path);

  const user = await getAuthUser(request, env);
  if (!user) return error('Not authenticated', 401);
  const db = env.EVENT_TRACK_DB;
  const event = await getActiveSeasonalEvent(db);
  if (!event) return error('No seasonal event', 404);
  const staff = await isDelveStaff(user, env);
  // No sign-up dates means this event has no sign-ups: members learn nothing about it here (staff still do).
  if (!event.signups_open_at && !staff) return error('No seasonal event', 404);
  const win = signupWindow(event);
  const me = String(user.discord_id);
  const body = async () => (await request.json().catch(() => ({}))) || {};

  try {
    if (is('GET', /^\/me$/)) {
      // Readable before open; `window` is the server's clock, so a wrong device clock can't open sign-ups early.
      return json({
        window: win,
        event: {
          name: event.name,
          starts_at: event.starts_at,
          signups_open_at: event.signups_open_at,
          signups_close_at: event.signups_close_at,
          cost: event.entry_cost_ingots ?? 50000,
        },
        status: await getMyStatus(db, event, me),
      });
    }
    if (is('GET', /^\/roster$/)) {
      if (win !== 'open' && !staff) return error('Sign-ups are not open', 409);
      return json({ players: await searchRoster(db, event, url.searchParams.get('q') || '') });
    }

    if (path.startsWith('/staff/') || path === '/report') {
      if (!staff) return error('Forbidden', 403);
      const audit = (action, details) =>
        auditUser(env, user, action, { event_id: event.id, ...details }, request);
      if (is('GET', /^\/report$/)) return json(await getReport(db, event));
      if (is('POST', /^\/staff\/sync-ingots$/)) {
        // Front of the mirror's ingot queue, no calls of our own (prod cron only; staging has none).
        const { results } = await db
          .prepare(
            `SELECT m.id FROM ironforged_members m JOIN seasonal_signups s ON s.discord_id = m.discord_id WHERE s.event_id = ?`,
          )
          .bind(event.id)
          .all();
        return json({
          queued: await prioritizeIngotSync(
            db,
            (results || []).map((r) => r.id),
          ),
        });
      }
      if (is('DELETE', /^\/staff\/signups\/[^/]+$/)) {
        await withdraw(db, event, seg[2]);
        await audit('seasonal_signup.staff_remove', { discord_id: seg[2] });
        return json({ success: true });
      }
      if (is('DELETE', /^\/staff\/groups\/[^/]+\/members\/[^/]+$/)) {
        await removeMember(db, event, seg[2], seg[4]);
        await audit('seasonal_signup.staff_group_remove', { group_id: seg[2], rsn_key: seg[4] });
        return json({ success: true });
      }
      if (is('POST', /^\/staff\/groups\/[^/]+\/members$/)) {
        const { rsn } = await body();
        await staffAddToGroup(db, event, seg[2], rsn);
        await audit('seasonal_signup.staff_group_add', { group_id: seg[2], rsn });
        return json({ success: true }, 201);
      }
      if (is('DELETE', /^\/staff\/groups\/[^/]+$/)) {
        await disbandGroup(db, event, seg[2]);
        await audit('seasonal_signup.staff_disband', { group_id: seg[2] });
        return json({ success: true });
      }
      return null;
    }

    const player = [
      is('POST', /^$/),
      is('DELETE', /^$/),
      is('POST', /^\/group\/invites$/),
      is('DELETE', /^\/group\/members\/[^/]+$/),
      is('DELETE', /^\/group$/),
      is('POST', /^\/group\/leave$/),
      is('POST', /^\/invites\/[^/]+$/),
    ];
    if (!player.some(Boolean)) return null;
    if (win !== 'open') return error('Sign-ups are not open', 409);

    // Leader-only actions act on the group the caller leads.
    const ledGroup = async () => {
      const g = await db
        .prepare(
          'SELECT id FROM seasonal_signup_groups WHERE event_id = ? AND leader_discord_id = ?',
        )
        .bind(event.id, me)
        .first();
      if (g) return g.id;
      return (await getMyStatus(db, event, me)).group
        ? error('Only the group leader can do that', 403)
        : error("You don't lead a group", 404);
    };
    const gid = async (fn) => {
      const id = await ledGroup();
      return id instanceof Response ? id : fn(id);
    };

    if (is('POST', /^$/)) {
      await signUp(db, event, me);
      return json({ status: await getMyStatus(db, event, me) }, 201);
    }
    if (is('DELETE', /^$/)) {
      await withdraw(db, event, me);
      return json({ success: true });
    }
    if (is('POST', /^\/group\/invites$/)) {
      const { rsn } = await body();
      if (!String(rsn || '').trim()) return error('rsn is required', 400);
      await invite(db, event, me, rsn);
      return json({ status: await getMyStatus(db, event, me) }, 201);
    }
    if (is('DELETE', /^\/group\/members\/[^/]+$/))
      return gid(async (id) => {
        await removeMember(db, event, id, seg[2]);
        return json({ success: true });
      });
    if (is('DELETE', /^\/group$/))
      return gid(async (id) => {
        await disbandGroup(db, event, id);
        return json({ success: true });
      });
    if (is('POST', /^\/group\/leave$/)) {
      await leaveGroup(db, event, me);
      return json({ success: true });
    }
    const { accept } = await body();
    if (typeof accept !== 'boolean') return error('accept must be true or false', 400);
    await answerInvite(db, event, me, seg[1], accept);
    return json({ success: true });
  } catch (e) {
    return error(e.message, e.status || 500);
  }
}
