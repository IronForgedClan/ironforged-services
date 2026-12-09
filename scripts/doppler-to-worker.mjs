// Reads `doppler secrets download --format json` on stdin, drops Doppler's own DOPPLER_* keys and the
// Access service token (CF_ACCESS_CLIENT_*, used only by local tools to get past the staging gate), and
// writes the rest as JSON for `wrangler secret bulk`. Never prints values; only key names go to stderr.
// Run by `npm run secrets:staging:doppler` and `secrets:prod:doppler`.
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  const all = JSON.parse(raw);
  const out = Object.fromEntries(
    Object.entries(all).filter(
      ([k, v]) => !k.startsWith('DOPPLER_') && !k.startsWith('CF_ACCESS_CLIENT_') && v !== '',
    ),
  );
  process.stderr.write(
    `pushing ${Object.keys(out).length} secrets: ${Object.keys(out).sort().join(', ')}\n`,
  );
  process.stdout.write(JSON.stringify(out));
});
