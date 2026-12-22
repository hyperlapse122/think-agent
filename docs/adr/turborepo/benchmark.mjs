// Usage: node docs/adr/turborepo/benchmark.mjs <pnpm|turbo> <cold|warm|app|package|config> [git revision]
// Clones the revision into a temporary directory, primes it for the scenario, then times the CI
// checks. Prints one JSON line. SKIP_TESTS=1 leaves out the app and package tests.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	cpSync,
	globSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

const TURBO = "2.11.17";
const edits = {
	cold: undefined,
	warm: undefined,
	app: "apps/agent/src/index.ts",
	package: "packages/plans/src/index.ts",
	config: "vite.config.ts",
};
const [tool, scenario, revision = "HEAD"] = process.argv.slice(2);
if (!["pnpm", "turbo"].includes(tool) || !(scenario in edits)) {
	throw new Error("Usage: benchmark.mjs <pnpm|turbo> <" + Object.keys(edits).join("|") + "> [rev]");
}
const tests = !process.env.SKIP_TESTS;
const suites = 'for suite in test/*.test.ts; do vp test --run "$suite" || exit 1; done';

const source = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const commit = execFileSync("git", ["rev-parse", revision], { encoding: "utf8" }).trim();
const root = mkdtempSync(join(tmpdir(), "turbo-benchmark-"));
const env = {
	...process.env,
	GITHUB_SHA: "a".repeat(40),
	MISE_TRUSTED_CONFIG_PATHS: root,
	TURBO_TELEMETRY_DISABLED: "1",
};

function sh(command) {
	const { status, stdout, stderr } = spawnSync("bash", ["-ec", command], {
		cwd: root,
		encoding: "utf8",
		env,
		maxBuffer: 1 << 28,
	});
	if (status) {
		throw new Error(command + "\n" + (stdout + stderr).slice(-6000));
	}
	return stdout + stderr;
}

function editJson(path, change) {
	const file = join(root, path);
	const value = JSON.parse(readFileSync(file, "utf8"));
	change(value);
	writeFileSync(file, JSON.stringify(value, undefined, "\t") + "\n");
}

function useTurbo() {
	cpSync(join(source, "docs/adr/turborepo/turbo.json"), join(root, "turbo.json"));
	writeFileSync(join(root, ".gitignore"), "\n.turbo/\n", { flag: "a" });
	editJson("package.json", ({ scripts }) => {
		scripts.layout = "node scripts/check-workspaces.mjs";
		scripts.format = "vp fmt apps packages scripts vite.config.ts tsconfig.base.json --check";
		scripts.lint = "vp lint apps packages scripts vite.config.ts";
	});
	editJson("apps/agent/package.json", ({ scripts }) => {
		scripts.build = "cf build";
		scripts.types = "cf workers types";
		scripts.test = suites;
	});
	sh("pnpm add --save-dev --workspace-root --save-exact turbo@" + TURBO);
}

const run = {
	pnpm: () =>
		sh(
			[
				tests
					? "pnpm run check"
					: "node scripts/check-workspaces.mjs && pnpm run build:packages && pnpm --filter @h82/agent exec cf workers types && pnpm exec vp fmt apps packages scripts vite.config.ts tsconfig.base.json --check && pnpm exec vp lint apps packages scripts vite.config.ts",
				tests && `(cd apps/agent && pnpm exec bash -ec '${suites}')`,
				"(cd apps/agent && pnpm exec cf build)",
			]
				.filter(Boolean)
				.join("\n"),
		),
	turbo: () =>
		sh(
			`pnpm exec turbo run layout format lint build ${tests ? "test" : ""} --output-logs=errors-only`,
		),
}[tool];

function artifacts() {
	const hash = createHash("sha256");
	for (const path of globSync(
		["packages/*/dist/**", "apps/agent/.cloudflare/output/**/*.{js,wasm,json}"],
		{ cwd: root },
	).toSorted()) {
		if (/\.(?:ts|js|wasm|json)$/u.test(path)) {
			hash.update(path).update(readFileSync(join(root, path)));
		}
	}
	return hash.digest("hex").slice(0, 16);
}

try {
	execFileSync("git", ["clone", "--quiet", "--no-checkout", source, root]);
	execFileSync("git", ["checkout", "--quiet", "--detach", commit], { cwd: root });
	sh("pnpm install --frozen-lockfile");
	if (tool === "turbo") {
		useTurbo();
	}
	if (scenario !== "cold") {
		run();
		if (edits[scenario]) {
			appendFileSync(join(root, edits[scenario]), "\n// Benchmark edit.\n");
		}
	}
	const start = performance.now();
	const output = run();
	const seconds = Number(((performance.now() - start) / 1000).toFixed(1));
	const cached = /Cached:\s+(\d+) cached, (\d+) total/u.exec(
		output.replaceAll(/\u001B\[[\d;]*m/gu, ""),
	);
	console.log(
		JSON.stringify({
			tool,
			scenario,
			seconds,
			tests,
			cached: cached ? cached[1] + "/" + cached[2] : undefined,
			artifacts: artifacts(),
			commit: commit.slice(0, 7),
			cpus: availableParallelism(),
		}),
	);
} finally {
	rmSync(root, { recursive: true, force: true });
}
