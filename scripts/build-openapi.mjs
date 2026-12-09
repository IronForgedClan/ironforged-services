/**
 * Builds src/generated/openapi.json (served at /v1/openapi.json) from openapi/v1.yaml.
 * `node scripts/build-openapi.mjs` writes it; `--check` exits 1 when the committed copy is stale.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const SRC = new URL('../openapi/v1.yaml', import.meta.url);
const OUT = new URL('../src/generated/openapi.json', import.meta.url);

/** @returns {Record<string, any>} The parsed OpenAPI document. */
export const buildSpec = () => parse(readFileSync(SRC, 'utf8'));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const json = `${JSON.stringify(buildSpec(), null, 2)}\n`;
  if (process.argv.includes('--check')) {
    if (readFileSync(OUT, 'utf8') !== json) {
      console.error('src/generated/openapi.json is stale: run `npm run openapi:build`');
      process.exit(1);
    }
    console.log('openapi.json is up to date');
  } else {
    writeFileSync(OUT, json);
    console.log('wrote src/generated/openapi.json');
  }
}
