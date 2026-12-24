import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

await test("workerd exposes JS controls but no declarative fixture inputs", () => {
	const { status, error, stdout, stderr } = spawnSync(
		"pnpm",
		["run", "test", "test/plugin-isolation.test.ts", "--silent=false"],
		{ cwd: new URL("../apps/agent/", import.meta.url), encoding: "utf8", timeout: 120_000 },
	);
	assert.ifError(error);
	assert.equal(status, 0, stdout + stderr);
	assert.match(stdout, /plugin-isolation dynamic stdout synthetic log-marker/);
	assert.match(stderr, /plugin-isolation dynamic stderr synthetic log-marker/);
	assert.match(stdout + stderr, /Error: synthetic-exception-marker/);
	assert.match(stdout, /declarative fixture completed/);
	for (const stream of [stdout, stderr]) {
		assert.doesNotMatch(stream, /synthetic-private-(valid|invalid|operation)/);
	}
});
