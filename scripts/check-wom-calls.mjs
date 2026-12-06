#!/usr/bin/env node
/**
 * Fails when Wise Old Man is called anywhere but src/lib/wom.js. Run by `npm run check:wom` in CI's
 * static analysis job.
 *
 * WOM admins have contacted the clan about request volume. lib/wom.js is where
 * caching, in-flight dedupe and the 429 breaker live, so a direct fetch would
 * skip all of it. A new WOM caller goes through womGet and needs a requests/day
 * estimate first (workspace rule: .claude/rules/external-apis.md).
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const allowed = new Set(['src/lib/wom.js']);
const pattern = /wiseoldman\.net/i;

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.(c|m)?js$/.test(name) && !/\.test\.(c|m)?js$/.test(name)) out.push(full);
  }
  return out;
}

const offenders = [];
for (const file of walk(join(root, 'src'))) {
  const rel = relative(root, file).split(sep).join('/');
  if (allowed.has(rel)) continue;
  readFileSync(file, 'utf8')
    .split('\n')
    .forEach((line, i) => {
      if (pattern.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
    });
}

if (offenders.length) {
  console.error('Wise Old Man must be called through src/lib/wom.js (womGet).');
  console.error(
    'Estimate the requests/day before adding a caller; see .claude/rules/external-apis.md.\n',
  );
  for (const line of offenders) console.error(`  ${line}`);
  process.exit(1);
}
console.log('WOM calls: all through src/lib/wom.js');
