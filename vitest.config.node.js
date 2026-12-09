import { defineConfig } from 'vitest/config';

/**
 * Node-environment Vitest for pure library units + v8 coverage.
 * Worker/route suites stay on vitest.config.js (Cloudflare pool).
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'src/lib/**/*.test.js',
      'src/routes/v1/**/*.test.js',
      'scripts/dev-login-lib.test.mjs',
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary', 'html', 'lcov'],
      reportsDirectory: './coverage',
      include: ['src/lib/**/*.js'],
      exclude: ['src/lib/**/*.test.js'],
    },
  },
});
