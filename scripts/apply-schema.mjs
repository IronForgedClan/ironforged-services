#!/usr/bin/env node
/**
 * Creates the Worker's tables on the Ironforged Clan D1 databases (run before the import on a fresh
 * database; re-running is a no-op). Only ever targets the clan account.
 *
 *   npm run db:schema:staging:doppler | db:schema:prod:doppler      (or: node scripts/apply-schema.mjs [--staging])
 *
 * Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (must be the clan account; see schema-lib).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordSchema, schemaSteps, isDuplicateColumn, clanCreds } from './schema-lib.mjs';

const CONFIG = resolve(dirname(fileURLToPath(import.meta.url)), '../wrangler.jsonc');
const NAMES = {
  auth: 'ironforged-auth',
  events: 'ironforged-events',
  attendance: 'ironforged-attendance',
};
const WIN = process.platform === 'win32';

const staging = process.argv.includes('--staging');
const creds = clanCreds(process.env);
const schema = await recordSchema();
const dir = mkdtempSync(join(tmpdir(), 'if-schema-'));

function run(name, args, creds) {
  try {
    execFileSync(
      'npx',
      args.map((a) => (WIN && /\s/.test(a) ? `"${a}"` : a)),
      {
        encoding: 'utf8',
        shell: WIN,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...creds },
      },
    );
    return 'applied';
  } catch (e) {
    // First lines only, with the token scrubbed: stderr must never carry credentials into a log.
    const msg = String(e.stderr || e.message)
      .split(creds.CLOUDFLARE_API_TOKEN)
      .join('***');
    if (isDuplicateColumn(msg)) return 'already there';
    throw new Error(`${name}: ${msg.split('\n').slice(0, 6).join('\n')}`);
  }
}

for (const [key, statements] of Object.entries(schema)) {
  const name = NAMES[key] + (staging ? '-dev' : '');
  const base = ['wrangler', 'd1', 'execute', name, '--remote', '--config', CONFIG];
  if (staging) base.push('--env', 'staging');
  const tally = { applied: 0, 'already there': 0 };
  schemaSteps(statements).forEach(({ sql }, i) => {
    const file = join(dir, `${key}-${i}.sql`);
    writeFileSync(file, `${sql}\n`);
    tally[run(name, [...base, '--file', file], creds)]++;
  });
  console.log(
    `${name}: ${statements.length} statements in ${tally.applied + tally['already there']} steps (${tally['already there']} columns already there)`,
  );
}
