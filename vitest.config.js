import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersConfig({
	test: {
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
