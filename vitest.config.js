import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersConfig({
  test: {
    // These two use node:test + node:sqlite and run under plain node (CI "Import script tests"), not in workerd.
    // archive/ holds retired features kept for reference; it is not part of the Worker.
    exclude: [
      'scripts/import-lib.test.mjs',
      'scripts/schema-lib.test.mjs',
      'archive/**',
      '**/node_modules/**',
    ],
    poolOptions: {
      workers: {
        wrangler: { configPath: './wrangler.jsonc' },
      },
    },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary', 'html', 'lcov'],
      reportsDirectory: './coverage',
      include: ['src/**/*.js'],
      exclude: ['src/**/*.test.js', '**/node_modules/**'],
    },
  },
});
