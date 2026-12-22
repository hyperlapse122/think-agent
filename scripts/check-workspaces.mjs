import { existsSync, globSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

// What every packages/* library has. Keys are paths into package.json.
const libraryManifest = {
	private: true,
	type: "module",
	exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } },
	files: ["dist"],
	"scripts.build": "vp pack",
	"scripts.dev": "vp pack --watch --no-clean",
	"scripts.test": "tsc -p . && node test/consumer.ts",
};
const libraryFiles = ["src/index.ts", "test/consumer.ts"];
const internalPaths = [...libraryFiles, "dist/index.js"];

// Workspaces build on the root configs. Each value is a line the file must contain.
const sharedConfig = {
	apps: {
		"tsconfig.json": '"extends": "../../tsconfig.base.json"',
		"vite.config.ts": 'import shared from "../../vite.config.ts";',
	},
	packages: {
		"tsconfig.json": '"extends": "../tsconfig.json"',
		"vite.config.ts": 'export { default } from "../../vite.config.ts";',
	},
};

const errors = [];
function requireLine(file, line) {
	if (!existsSync(file) || !readFileSync(file, "utf8").includes(line)) {
		errors.push(`${file}: add the line ${line}`);
	}
}
function requireSharedConfig(directory, kind) {
	for (const [file, line] of Object.entries(sharedConfig[kind])) {
		requireLine(directory + "/" + file, line);
	}
}

requireLine("packages/tsconfig.json", '"extends": "../tsconfig.base.json"');
for (const path of globSync("apps/*/package.json")) {
	requireSharedConfig(path.slice(0, -"/package.json".length), "apps");
}
for (const entry of readdirSync("packages", { withFileTypes: true })) {
	const directory = "packages/" + entry.name;
	if (!entry.isDirectory()) {
		continue;
	}
	if (!existsSync(directory + "/package.json")) {
		errors.push(directory + ": add package.json or remove the directory");
		continue;
	}
	const manifest = JSON.parse(readFileSync(directory + "/package.json", "utf8"));
	for (const [key, expected] of Object.entries(libraryManifest)) {
		const actual = key.split(".").reduce((value, part) => value?.[part], manifest);
		if (!isDeepStrictEqual(actual, expected)) {
			errors.push(`${directory}: set "${key}" in package.json to ${JSON.stringify(expected)}`);
		}
	}
	requireSharedConfig(directory, "packages");
	for (const file of libraryFiles) {
		if (!existsSync(directory + "/" + file)) {
			errors.push(`${directory}: add ${file}`);
		}
	}
	const { resolve: resolveFromPackage } = createRequire(resolve(directory, "package.json"));
	for (const path of internalPaths) {
		let code;
		try {
			resolveFromPackage(manifest.name + "/" + path);
		} catch (error) {
			code = error.code;
		}
		if (code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") {
			errors.push(`${directory}: ${path} is importable, export only "." in package.json`);
			break;
		}
	}
}
// The exports map does not cover relative paths, and the build would inline what they reach.
for (const file of globSync("{apps,packages}/*/{src,test}/**/*.{ts,mjs}")) {
	const workspace = resolve(...file.split(sep).slice(0, 2)) + sep;
	const source = readFileSync(file, "utf8");
	for (const [, path] of source.matchAll(/(?:\bfrom|\bimport)[\s(]*["'](\.[^"']*)["']/gu)) {
		if (!resolve(dirname(file), path).startsWith(workspace)) {
			errors.push(`${file}: import the package by name instead of ${path}`);
		}
	}
}
if (errors.length) {
	throw new Error("Workspace conventions:\n" + errors.join("\n"));
}

const manifests = new Map();
for (const path of globSync("{apps,packages}/*/package.json")) {
	const manifest = JSON.parse(readFileSync(path, "utf8"));
	if (manifests.has(manifest.name)) {
		throw new Error("Duplicate workspace " + manifest.name);
	}
	manifests.set(manifest.name, { app: path.startsWith("apps/"), manifest });
}

if (!manifests.size) {
	throw new Error("No workspace manifests found. Run from the repository root.");
}

const checked = new Set();
function visit(name, parents) {
	if (checked.has(name)) {
		return;
	}
	if (parents.includes(name)) {
		throw new Error([...parents, name].join(" -> "));
	}
	const { manifest } = manifests.get(name);
	for (const group of [
		"dependencies",
		"devDependencies",
		"optionalDependencies",
		"peerDependencies",
	]) {
		for (const [target, version] of Object.entries(manifest[group] ?? {})) {
			if (!manifests.has(target) && !version.startsWith("workspace:")) {
				continue;
			}
			if (
				!manifests.has(target) ||
				manifests.get(target).app ||
				!version.startsWith("workspace:")
			) {
				throw new Error("Invalid workspace dependency " + name + " -> " + target);
			}
			visit(target, [...parents, name]);
		}
	}
	checked.add(name);
}
for (const name of manifests.keys()) {
	visit(name, []);
}
