import { defineConfig } from "vitest/config";

export default defineConfig({
	// The build bakes this in from FANGORN_BUILDER_CODE; tests pin it (tsdown.config.ts).
	define: { __FANGORN_BUILDER_CODE__: JSON.stringify("bc_2py2ucqf") },
	test: {
		include: ["src/e2e/**/*.e2e.test.ts"],
		// Each file starts its own anvil, but they share one forge build directory.
		fileParallelism: false,
	},
});
