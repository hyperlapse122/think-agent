import { globSync, readFileSync } from "node:fs";

const manifests = new Map();
for (const path of globSync("{apps,packages}/*/package.json")) {
	const manifest = JSON.parse(readFileSync(path, "utf8"));
	if (manifests.has(manifest.name)) {
		throw new Error("Duplicate workspace " + manifest.name);
	}
	const app = path.startsWith("apps/");
	if (!app && !manifest.exports) {
		throw new Error("Missing exports in " + path);
	}
	manifests.set(manifest.name, { app, manifest });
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
