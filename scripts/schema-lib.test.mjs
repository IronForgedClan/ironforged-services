/**
 * Unit tests for scripts/schema-lib.mjs (run by `node --test`, CI "Import script tests"): the schema
 * recorded from src/db/init.js is non-empty per database, re-applies cleanly, and the account guard refuses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  recordSchema,
  schemaSteps,
  isDuplicateColumn,
  clanCreds,
  missingTables,
} from './schema-lib.mjs';
import { TARGET_ACCOUNT_ID, SOURCE_ACCOUNT_ID } from './import-lib.mjs';

const schema = await recordSchema();

test('every database records statements', () => {
  for (const db of ['auth', 'events', 'attendance'])
    assert.ok(schema[db].length > 0, `${db} recorded nothing`);
});

test('applying the statements twice succeeds (idempotent)', () => {
  for (const [name, statements] of Object.entries(schema)) {
    const mem = new DatabaseSync(':memory:');
    for (let pass = 0; pass < 2; pass++)
      for (const { sql, alter } of schemaSteps(statements)) {
        try {
          mem.exec(sql);
        } catch (e) {
          // Only a repeated ADD COLUMN may fail, and only on the second pass.
          assert.ok(
            alter && pass === 1 && isDuplicateColumn(e.message),
            `${name}: ${sql}: ${e.message}`,
          );
        }
      }
  }
});

test('the guard refuses any account but the clan account', () => {
  const ok = { CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: TARGET_ACCOUNT_ID };
  assert.equal(clanCreds(ok).CLOUDFLARE_ACCOUNT_ID, TARGET_ACCOUNT_ID);
  assert.throws(() => clanCreds({ ...ok, CLOUDFLARE_ACCOUNT_ID: SOURCE_ACCOUNT_ID }), /Refused/);
  assert.throws(() => clanCreds({ ...ok, CLOUDFLARE_ACCOUNT_ID: undefined }), /Refused/);
  assert.throws(() => clanCreds({ CLOUDFLARE_ACCOUNT_ID: TARGET_ACCOUNT_ID }), /TOKEN/);
});

test('missingTables lists the tables a database lacks', () => {
  assert.deepEqual(missingTables(['a', 'b'], ['a']), ['b']);
});
