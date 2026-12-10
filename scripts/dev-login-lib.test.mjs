/**
 * Unit tests for scripts/dev-login-lib.mjs: target and RSN checks, the preview link, the pinned
 * staging D1 command, and runDevLogin's refusals, lookup, success and cleanup paths.
 */
import { describe, it, expect } from 'vitest';
import { verifyJWT, hashString } from '../src/utils/jwt.js';
import {
  isAllowedTarget,
  isValidRsn,
  buildPreviewUri,
  d1Command,
  runDevLogin,
} from './dev-login-lib.mjs';

const TARGET = 'https://ironforged.dev/staff';
const SECRET = 'test-secret-value';
const NOW = Date.UTC(2026, 10, 1, 12, 0, 0);
const TWELVE_HOURS = 12 * 60 * 60 * 1000;

/** Fakes for every outside call, recording the order and everything said or sent. */
function harness({
  users = [{ discord_id: '123', is_banned: 0 }],
  me,
  openError,
  env = {},
  args = [TARGET],
} = {}) {
  const calls = [];
  const sql = [];
  const stdout = [];
  const opened = [];
  const bearers = [];
  const headers = [];
  const opts = {
    args,
    env: {
      DOPPLER_CONFIG: 'stg',
      JWT_SECRET: SECRET,
      DEV_LOGIN_RSN: 'Some Name-1',
      DEV_LOGIN_PREVIEW_URI: 'vscode://example.preview/preview?url=',
      CF_ACCESS_CLIENT_ID: 'access-id',
      CF_ACCESS_CLIENT_SECRET: 'access-secret',
      ...env,
    },
    now: () => NOW,
    log: (line) => stdout.push(line),
    d1: async (statement) => {
      sql.push(statement);
      calls.push(statement.split(' ')[0]);
      return statement.startsWith('SELECT') ? users : [];
    },
    fetch: async (url, init) => {
      calls.push('fetch');
      bearers.push(init.headers.Authorization.slice('Bearer '.length));
      headers.push(init.headers);
      return me
        ? me(url)
        : new Response(JSON.stringify({ authenticated: true, user: { id: '123' } }));
    },
    openUrl: async (uri) => {
      calls.push('open');
      opened.push(uri);
      if (openError) throw new Error(`Command failed: code --open-url ${uri}`);
    },
  };
  return { opts, calls, sql, stdout, opened, bearers, headers };
}

const fails = async (opts) => {
  try {
    await runDevLogin(opts);
  } catch (err) {
    return err.message;
  }
  throw new Error('expected runDevLogin to fail');
};

describe('isAllowedTarget', () => {
  it.each([TARGET, 'https://ironforged.dev/', 'http://localhost:5173/'])('accepts %s', (url) => {
    expect(isAllowedTarget(url)).toBe(true);
  });

  it.each([
    'https://ironforged.gg/',
    'https://other.example/',
    'https://evil.pages.dev/',
    'http://ironforged.dev/',
    'http://localhost.evil.com/',
    'https://ironforged.dev.evil.com/',
    'https://ironforged.dev:8443/',
    'http://user@localhost:5173/',
    'http://localhost:5173@evil.com/',
    'https://evil.com\\@ironforged.dev/',
    'https://dev.ironforged.dev/',
    'https://api.ironforged.dev/',
    'file:///etc/passwd',
    'not a url',
    '',
  ])('refuses %s', (url) => {
    expect(isAllowedTarget(url)).toBe(false);
  });
});

describe('isValidRsn', () => {
  it.each(['Some Name-1', 'a', 'under_score', 'Twelve Chars'])('accepts %s', (rsn) => {
    expect(isValidRsn(rsn)).toBe(true);
  });

  it.each([
    "a'; DROP TABLE users;--",
    'Thirteen Char',
    '',
    '   ',
    ' Name',
    'Name ',
    "O'Neil",
    'a"b',
    'a\nb',
    'a%b',
  ])('refuses %j', (rsn) => {
    expect(isValidRsn(rsn)).toBe(false);
  });
});

describe('buildPreviewUri', () => {
  const PREFIX = 'vscode://example.preview/preview?url=';

  it('refuses without a configured prefix', () => {
    expect(() => buildPreviewUri('https://ironforged.dev/staff', 'tok', '')).toThrow(
      /DEV_LOGIN_PREVIEW_URI/,
    );
  });

  it('encodes the target with auth_token inside the url parameter', () => {
    const uri = buildPreviewUri('https://ironforged.dev/staff?a=1&b=2#top', 'tok.en-1', PREFIX);
    expect(uri.startsWith(PREFIX + 'https%3A%2F%2Fironforged.dev')).toBe(true);
    const query = uri.slice(uri.indexOf('?') + 1);
    // One parameter only: the target's own & and the token are all encoded inside it.
    expect(query).not.toContain('&');
    const inner = new URL(decodeURIComponent(query.slice('url='.length)));
    expect(inner.origin + inner.pathname).toBe(TARGET);
    expect(inner.searchParams.get('a')).toBe('1');
    expect(inner.searchParams.get('b')).toBe('2');
    expect(inner.searchParams.get('auth_token')).toBe('tok.en-1');
    expect(inner.hash).toBe('#top');
  });

  it('replaces any auth_token the target already carries', () => {
    const uri = buildPreviewUri('http://localhost:5173/?auth_token=old', 'new', PREFIX);
    const inner = new URL(decodeURIComponent(uri.slice(uri.indexOf('url=') + 4)));
    expect(inner.searchParams.getAll('auth_token')).toEqual(['new']);
  });
});

describe('d1Command', () => {
  it('is pinned to the staging database and environment', () => {
    expect(d1Command('SELECT 1')).toBe(
      'npx wrangler d1 execute ironforged-auth-dev --env staging --remote --json --command "SELECT 1"',
    );
  });

  it.each([
    'SELECT "x"',
    'SELECT 1\n',
    'SELECT $x',
    'SELECT `x`',
    'SELECT %x%',
    'SELECT 1 & calc',
    'SELECT 1 | x',
  ])('refuses SQL that could leave its shell quotes: %j', (sql) => {
    expect(() => d1Command(sql)).toThrow();
  });
});

describe('runDevLogin refusals write nothing', () => {
  const refusals = [
    ['a production target', { args: ['https://ironforged.gg/'] }, /refused/i],
    ['another site', { args: ['https://other.example/'] }, /refused/i],
    ['no target', { args: [] }, /usage/i],
    ['extra arguments', { args: [TARGET, '--env=production'] }, /usage/i],
    ['a non-staging ENVIRONMENT', { env: { ENVIRONMENT: 'production' } }, /staging/i],
    ['a non-staging Doppler config', { env: { DOPPLER_CONFIG: 'prd' } }, /stg/],
    ['no Doppler at all', { env: { DOPPLER_CONFIG: undefined } }, /stg/],
    ['no JWT_SECRET', { env: { JWT_SECRET: undefined } }, /JWT_SECRET/],
    ['no DEV_LOGIN_RSN', { env: { DEV_LOGIN_RSN: undefined } }, /DEV_LOGIN_RSN/],
    [
      'no DEV_LOGIN_PREVIEW_URI',
      { env: { DEV_LOGIN_PREVIEW_URI: undefined } },
      /DEV_LOGIN_PREVIEW_URI/,
    ],
    [
      'an invalid DEV_LOGIN_RSN',
      { env: { DEV_LOGIN_RSN: "a'; DROP TABLE users;--" } },
      /DEV_LOGIN_RSN/,
    ],
  ];

  it.each(refusals)('%s', async (_name, input, message) => {
    const h = harness(input);
    expect(await fails(h.opts)).toMatch(message);
    expect(h.calls).toEqual([]);
  });

  it('accepts ENVIRONMENT=staging', async () => {
    const h = harness({ env: { ENVIRONMENT: 'staging' } });
    await runDevLogin(h.opts);
    expect(h.calls).toContain('open');
  });
});

describe('runDevLogin lookup', () => {
  it('matches the RSN ignoring case and treating - _ and space alike', async () => {
    const h = harness({ env: { DEV_LOGIN_RSN: 'Some_Name-1' } });
    await runDevLogin(h.opts);
    expect(h.sql[0]).toContain(`REPLACE(REPLACE(LOWER(rsn), '_', ' '), '-', ' ') = 'some name 1'`);
  });

  it('exits with a clear message when nothing matches, writing nothing', async () => {
    const h = harness({ users: [] });
    expect(await fails(h.opts)).toMatch(/No staging user.*Some Name-1/);
    expect(h.calls).toEqual(['SELECT']);
  });

  it('refuses to pick between two matching accounts', async () => {
    const h = harness({ users: [{ discord_id: '1' }, { discord_id: '2' }] });
    expect(await fails(h.opts)).toMatch(/more than one/i);
    expect(h.calls).toEqual(['SELECT']);
  });

  it('refuses a banned account, as OAuth login does', async () => {
    const h = harness({ users: [{ discord_id: '1', is_banned: 1 }] });
    expect(await fails(h.opts)).toMatch(/banned/i);
    expect(h.calls).toEqual(['SELECT']);
  });

  it('refuses a discord_id that would not be safe in SQL', async () => {
    const h = harness({ users: [{ discord_id: `1'); DROP TABLE users;--` }] });
    expect(await fails(h.opts)).toMatch(/discord_id/);
    expect(h.calls).toEqual(['SELECT']);
  });
});

describe('runDevLogin success', () => {
  it('runs lookup, insert, sign, /auth/me, open in order', async () => {
    const h = harness();
    await runDevLogin(h.opts);
    expect(h.calls).toEqual(['SELECT', 'INSERT', 'fetch', 'open']);
  });

  it('inserts a normal session and signs a 12-hour token for it', async () => {
    const h = harness();
    const realNow = Date.now;
    Date.now = () => NOW; // verifyJWT checks exp against the clock
    try {
      await runDevLogin(h.opts);
      const claims = await verifyJWT(h.bearers[0], SECRET);
      expect(claims.sub).toBe('123');
      expect(claims.exp).toBe(NOW + TWELVE_HOURS);

      const expiresAt = new Date(NOW + TWELVE_HOURS).toISOString();
      expect(h.sql[1]).toBe(
        'INSERT INTO sessions (id, discord_id, token_hash, user_agent, ip_address, expires_at) VALUES ' +
          `('${claims.sid}', '123', '${await hashString(claims.sid)}', 'dev-login', NULL, '${expiresAt}')`,
      );
    } finally {
      Date.now = realNow;
    }
  });

  it('checks the session on the staging API host', async () => {
    let asked;
    const h = harness({
      me: (url) => {
        asked = url;
        return new Response(JSON.stringify({ authenticated: true, user: { id: '123' } }));
      },
    });
    await runDevLogin(h.opts);
    expect(asked).toBe('https://api.ironforged.dev/auth/me');
  });

  it('passes the Cloudflare Access service token to the staging API', async () => {
    const h = harness();
    await runDevLogin(h.opts);
    expect(h.headers[0]['CF-Access-Client-Id']).toBe('access-id');
    expect(h.headers[0]['CF-Access-Client-Secret']).toBe('access-secret');
  });

  it.each(['CF_ACCESS_CLIENT_ID', 'CF_ACCESS_CLIENT_SECRET'])(
    'refuses before touching D1 when %s is missing',
    async (name) => {
      const h = harness({ env: { [name]: undefined } });
      expect(await fails(h.opts)).toMatch(/CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET/);
      expect(h.calls).toEqual([]);
    },
  );

  it('prints only the url, the RSN and the expiry', async () => {
    const h = harness();
    await runDevLogin(h.opts);
    expect(h.stdout).toEqual([
      `Opened ${TARGET} as Some Name-1, expires ${new Date(NOW + TWELVE_HOURS).toISOString()}`,
    ]);
    expect(h.opened[0]).toContain(encodeURIComponent(h.bearers[0]));
  });

  it('never lets the token or secret reach stdout or wrangler', async () => {
    const h = harness();
    await runDevLogin(h.opts);
    const token = h.bearers[0];
    for (const text of [...h.stdout, ...h.sql, ...h.sql.map(d1Command)]) {
      expect(text).not.toContain(token);
      expect(text).not.toContain(token.split('.')[2]);
      expect(text).not.toContain(SECRET);
    }
  });

  it('hides a token the caller put in the target from what it prints', async () => {
    const h = harness({ args: [`${TARGET}?auth_token=OLDTOKEN`] });
    await runDevLogin(h.opts);
    expect(h.stdout.join('\n')).not.toContain('OLDTOKEN');
  });
});

describe('runDevLogin failed checks remove the session and never open', () => {
  const json =
    (body, status = 200) =>
    () =>
      new Response(JSON.stringify(body), { status });

  it.each([
    ['a 401', json({}, 401)],
    // The API answers a bad token with 200 {authenticated:false}, not 401.
    ['authenticated:false', json({ authenticated: false })],
  ])(
    '%s says the secret may not match or the session was not visible, and never to change a secret',
    async (_name, me) => {
      const h = harness({ me });
      expect(await fails(h.opts)).toBe(
        "The Doppler stg JWT_SECRET does not match staging, or the session wasn't visible on staging. Try again. Session removed.",
      );
      expect(h.calls).toEqual(['SELECT', 'INSERT', 'fetch', 'DELETE']);
      expect(h.sql[2]).toMatch(
        /^DELETE FROM sessions WHERE id = '[0-9a-f-]+' AND user_agent = 'dev-login'$/,
      );
      expect(h.opened).toEqual([]);
    },
  );

  it.each([
    ['a 500', json({}, 500)],
    ['a different user', json({ authenticated: true, user: { id: '999' } })],
    ['a non-JSON reply', () => new Response('<html>')],
    [
      'a network failure',
      () => {
        throw new TypeError('fetch failed');
      },
    ],
  ])('%s', async (_name, me) => {
    const h = harness({ me });
    const message = await fails(h.opts);
    expect(message).toMatch(/\/auth\/me/);
    expect(message).not.toMatch(/does not match/);
    expect(h.calls).toEqual(['SELECT', 'INSERT', 'fetch', 'DELETE']);
    expect(message).not.toContain(h.bearers[0]);
  });

  it('names the session if the cleanup itself fails', async () => {
    const h = harness({ me: json({ authenticated: false }) });
    const d1 = h.opts.d1;
    h.opts.d1 = async (statement) => {
      if (statement.startsWith('DELETE')) throw new Error('d1 down');
      return d1(statement);
    };
    const message = await fails(h.opts);
    expect(message).toMatch(
      /^The Doppler stg JWT_SECRET does not match staging, or the session wasn't visible on staging\. Try again\. Could not remove session [0-9a-f-]+; it expires at \S+\.$/,
    );
    expect(message).not.toMatch(/session removed/i);
  });

  it('says the session went, once, on every other failure', async () => {
    const bad = harness({ me: json({}, 500) });
    expect(await fails(bad.opts)).toBe(
      'Unexpected reply from https://api.ironforged.dev/auth/me (status 500). Session removed.',
    );
    const net = harness({
      me: () => {
        throw new TypeError('fetch failed');
      },
    });
    expect(await fails(net.opts)).toBe(
      'Could not read https://api.ironforged.dev/auth/me (status none). Session removed.',
    );
    const open = harness({ openError: true });
    expect(await fails(open.opts)).toBe(
      'Could not run code --open-url. Is VS Code on your PATH? Session removed.',
    );
  });

  it('removes the session when the token cannot be signed', async () => {
    const h = harness({ env: { JWT_SECRET: Symbol('not usable') } });
    expect(await fails(h.opts)).toMatch(/Session removed\.$/);
    expect(h.calls).toEqual(['SELECT', 'INSERT', 'DELETE']);
    expect(h.opened).toEqual([]);
  });

  it('removes the session when code cannot be run, without repeating the command', async () => {
    const h = harness({ openError: true });
    const message = await fails(h.opts);
    expect(message).toMatch(/code --open-url/);
    expect(message).not.toContain(h.bearers[0]);
    expect(message).not.toContain('vscode://');
    expect(h.calls).toEqual(['SELECT', 'INSERT', 'fetch', 'open', 'DELETE']);
  });
});
