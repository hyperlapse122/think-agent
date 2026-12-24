import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./validate-plugin-manifest.mjs", import.meta.url));
const schema = (name, maxLength) => ({
	type: "object",
	properties: { [name]: { type: "string", maxLength } },
	required: [name],
	additionalProperties: false,
});

function run(...args) {
	const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
	assert.ifError(result.error);
	assert.doesNotMatch(result.stdout + result.stderr, /plugin-private-path|private-marker/u);
	return result;
}

await test("validates optional plugin fixture files with safe diagnostics", () => {
	const directory = mkdtempSync(join(tmpdir(), "plugin-private-path-"));
	const manifest = join(directory, "manifest.json");
	const input = join(directory, "input.json");
	const output = join(directory, "output.json");
	const missing = join(directory, "missing.json");
	try {
		writeFileSync(
			manifest,
			JSON.stringify({
				id: "word-count",
				version: "1",
				description: "Count words.",
				capabilities: ["transform"],
				input: schema("text", 1024),
				output: schema("count", 4),
			}),
		);
		writeFileSync(input, '{"text":"two words"}');
		writeFileSync(output, '{"count":"2"}');

		const legacy = run(manifest);
		assert.equal(legacy.status, 0, legacy.stderr);
		assert.equal(legacy.stdout, "Plugin manifest is valid.\n");
		for (const flags of [
			["--input", input],
			["--output", output],
			["--output", output, "--input", input],
		]) {
			const result = run(manifest, ...flags);
			assert.equal(result.status, 0, result.stderr);
		}

		writeFileSync(output, '{"count":"2","private-marker":"extra"}');
		const invalid = run(manifest, "--input", input, "--output", output);
		assert.equal(invalid.status, 1, invalid.stderr);
		assert.match(invalid.stderr, /^Output /u);
		assert.equal(invalid.stdout, "");

		writeFileSync(input, '{"text":"private-marker"}'.padEnd(8193));
		const oversized = run(manifest, "--input", input);
		assert.equal(oversized.status, 1);
		assert.match(oversized.stderr, /^Input must be at most 8192 bytes\./u);

		for (const args of [
			[manifest, "--input", missing],
			[manifest, "--output", directory],
			[manifest, "--input"],
			[manifest, "--input", input, "--input", input],
			[manifest, "--input", "--output", output],
			[manifest, "--unknown", input],
			[manifest, input],
		]) {
			assert.equal(run(...args).status, 2);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
