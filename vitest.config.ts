import { defineConfig } from "vitest/config";

export default defineConfig({
	// The build bakes this in from FANGORN_BUILDER_CODE; tests pin it (tsdown.config.ts).
	define: { __FANGORN_BUILDER_CODE__: JSON.stringify("bc_2py2ucqf") },
	test: {
		clearMocks: true,
		coverage: {
			include: ["src/**/*.ts"],
			reporter: ["html", "lcov"],
			provider: "v8",
		},
		// dist: stale local builds of old tests (gitignored), some hit live Pinata.
		exclude: ["lib", "dist", "**/*e2e.test.ts", "node_modules"],
		environment: "node",
		pool: "forks",
		server: {
			deps: {
				inline: [/@wagmi/, /viem/, /@noble/, /@scure/],
			},
		},
	},
});
