import { defineConfig } from 'vitest/config';

// Tests run in plain Node against the D1 adapter (node:sqlite), a fake
// Telegram Bot API and the in-memory realtime hub. See test/harness.js.
export default defineConfig({
	test: {
		environment: 'node',
		include: ['test/**/*.test.js'],
		pool: 'forks',
		poolOptions: {
			// Several tests start real server processes (federation); fewer parallel
			// workers keep the others from timing out on small machines.
			forks: { execArgv: ['--experimental-sqlite', '--no-warnings=ExperimentalWarning'], maxForks: 2 },
		},
		testTimeout: 20000,
		// The first harness of a file imports the whole server (~10 s on a small machine).
		hookTimeout: 30000,
	},
});
