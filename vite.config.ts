import workersLint from "@cloudflare/oxlint-config/vite-plus";
import { defineConfig } from "vite-plus";

export default defineConfig({
	fmt: { useTabs: true },
	lint: {
		extends: [workersLint],
		env: workersLint.env,
		ignorePatterns: workersLint.ignorePatterns,
		options: { typeAware: true, typeCheck: true },
		// apps/agent loads this config too, and globs resolve from the loading config's
		// directory. So each app path is written from both places.
		overrides: [
			{
				// `import * as entrypoint` lets defineConfig infer the Worker's types.
				// cf only reads the entrypoint's path and doesn't load the module.
				files: ["cloudflare.config.ts", "apps/agent/cloudflare.config.ts"],
				rules: { "import/no-namespace": "off" },
			},
			{
				// Workers Logs captures console output from the Worker.
				files: ["src/**", "apps/agent/src/**"],
				rules: {
					"no-console": ["error", { allow: ["log", "warn", "error"] }],
				},
			},
		],
	},
	pack: {
		entry: ["src/index.ts"],
		dts: true,
		// Libraries run in a Worker. With failOnWarn, a node: import fails the build.
		platform: "neutral",
		failOnWarn: true,
		// Bundling a dependency would give the Worker a second copy of it.
		deps: { onlyBundle: [] },
	},
});
