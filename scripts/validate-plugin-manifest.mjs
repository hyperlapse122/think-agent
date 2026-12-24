import { constants } from "node:fs";
import { open } from "node:fs/promises";
import {
	MAX_PLUGIN_MANIFEST_BYTES,
	validatePluginManifest,
} from "../apps/agent/src/plugin-manifest.ts";

async function readManifest(path) {
	const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		if (!(await file.stat()).isFile()) {
			throw new Error("Expected a regular file.");
		}
		const bytes = new Uint8Array(MAX_PLUGIN_MANIFEST_BYTES + 1);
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

async function main(args) {
	if (args.length !== 1) {
		process.stderr.write("Usage: node scripts/validate-plugin-manifest.mjs <manifest.json>\n");
		return 2;
	}
	let bytes;
	try {
		bytes = await readManifest(args[0]);
	} catch {
		process.stderr.write("Could not read a regular manifest file.\n");
		return 2;
	}
	const result = validatePluginManifest(bytes);
	if (!result.ok) {
		process.stderr.write(result.message + "\n");
		return 1;
	}
	process.stdout.write("Plugin manifest is valid.\n");
	return 0;
}

process.exitCode = await main(process.argv.slice(2));
