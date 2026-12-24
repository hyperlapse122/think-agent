import { constants } from "node:fs";
import { open } from "node:fs/promises";
import {
	MAX_PLUGIN_MANIFEST_BYTES,
	MAX_PLUGIN_PAYLOAD_BYTES,
	validatePluginInput,
	validatePluginManifest,
	validatePluginOutput,
} from "../apps/agent/src/plugin-manifest.ts";

const fixtureChecks = {
	"--input": { label: "input", validate: validatePluginInput },
	"--output": { label: "output", validate: validatePluginOutput },
};

async function readRegularFile(path, maxBytes) {
	const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		if (!(await file.stat()).isFile()) {
			throw new Error("Expected a regular file.");
		}
		const bytes = new Uint8Array(maxBytes + 1);
		let length = 0;
		while (length < bytes.length) {
			const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
			if (!bytesRead) {
				break;
			}
			length += bytesRead;
		}
		return bytes.subarray(0, length);
	} finally {
		await file.close();
	}
}

async function main([manifestPath, ...args]) {
	const fixtures = new Map();
	for (let index = 0; index < args.length; index += 2) {
		const [flag, path] = [args[index], args[index + 1]];
		if (
			!Object.hasOwn(fixtureChecks, flag) ||
			!path ||
			path.startsWith("--") ||
			fixtures.has(flag)
		) {
			return usage();
		}
		fixtures.set(flag, path);
	}
	if (!manifestPath) {
		return usage();
	}
	let bytes;
	try {
		bytes = await readRegularFile(manifestPath, MAX_PLUGIN_MANIFEST_BYTES);
	} catch {
		process.stderr.write("Could not read a regular manifest file.\n");
		return 2;
	}
	const result = validatePluginManifest(bytes);
	if (!result.ok) {
		process.stderr.write(result.message + "\n");
		return 1;
	}
	const checked = ["Plugin manifest is valid."];
	for (const [flag, path] of fixtures) {
		const { label, validate } = fixtureChecks[flag];
		let fixture;
		try {
			fixture = await readRegularFile(path, MAX_PLUGIN_PAYLOAD_BYTES);
		} catch {
			process.stderr.write(`Could not read a regular ${label} fixture file.\n`);
			return 2;
		}
		const payload = validate(fixture, result.manifest);
		if (!payload.ok) {
			process.stderr.write(payload.message + "\n");
			return 1;
		}
		checked.push(`Plugin ${label} fixture is valid.`);
	}
	process.stdout.write(checked.join("\n") + "\n");
	return 0;
}

function usage() {
	process.stderr.write(
		"Usage: node scripts/validate-plugin-manifest.mjs <manifest.json> [--input <input.json>] [--output <output.json>]\n",
	);
	return 2;
}

process.exitCode = await main(process.argv.slice(2));
