/**
 * Tests for clan_rank_config.xp_required: the column, an old table without it, and
 * GET /clan/ranks/config.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { apiRequest, initTestTables } from './helpers.js';
import { initClanTables } from '../src/db/init.js';

describe('clan_rank_config xp_required', () => {
  it('has the column, survives an old table without it, and /clan/ranks/config returns it', async () => {
    await initTestTables(env);
    await env.EVENT_TRACK_DB.prepare('DROP TABLE IF EXISTS clan_rank_config').run();
    await env.EVENT_TRACK_DB.prepare(
      'CREATE TABLE clan_rank_config (id INTEGER PRIMARY KEY AUTOINCREMENT, rank_name TEXT NOT NULL UNIQUE, display_name TEXT, min_points INTEGER NOT NULL, color TEXT, icon TEXT, sort_order INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)',
    ).run();
    await initClanTables(env.EVENT_TRACK_DB);
    await env.EVENT_TRACK_DB.prepare(
      "INSERT INTO clan_rank_config (rank_name, display_name, min_points, xp_required) VALUES ('god', 'God', 20000, 500000)",
    ).run();
    const res = await worker.fetch(apiRequest('/clan/ranks/config'), env, createExecutionContext());
    const body = await res.json();
    expect(body.ranks[0].xp_required).toBe(500000);
  });
});
