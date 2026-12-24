import type { Client } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import type { Skill } from "@modelcontextprotocol/client/ext/skills";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	containsCredential,
	containsCredentialFields,
	CREDENTIAL_BLOCKED,
} from "./credential-filter.ts";
import { blockedInstruction, INSTRUCTION_BLOCKED, requireScanned } from "./instruction-scan.ts";

/** The skills of one server that the owner turned on, by URI, each with the entry that was approved. */
export type ApprovedSkills = Record<string, Skill>;

const MANIFEST = "SKILL.md";
// A URI goes into the prompt as it is, so it must not hold a line of its own.
const PLAIN_URI = /^[^\s\p{C}]{1,2048}$/u;

function oneLine(text: string, max: number) {
	return text.replaceAll(/\s+/gu, " ").slice(0, max).toWellFormed();
}

/** What an approval holds of an entry. */
function pinned({ uri, frontmatter, resources }: Skill): Skill {
	return {
		uri,
		frontmatter,
		resources:
			resources === "dynamic"
				? resources
				: resources
						.map(({ uri, digest, size }) => ({ uri, digest, size }))
						.toSorted((a, b) => a.uri.localeCompare(b.uri)),
	};
}

/** Names what the owner reviewed, so that `/mcp use` can refuse an entry that changed since. */
export function codeOf(skill: Skill) {
	return createHash("sha256")
		.update(JSON.stringify(pinned(skill)))
		.digest("hex")
		.slice(0, 16);
}

function stateOf(skill: Skill, approved: ApprovedSkills) {
	const stored = approved[skill.uri];
	if (!stored) {
		return "off";
	}
	return isDeepStrictEqual(pinned(skill), stored) ? "on" : "changed";
}

/** The skills that `ref` names, as a URI or as a name. */
function named(skills: Array<Skill>, ref: string) {
	const byUri = skills.filter(({ uri }) => uri === ref);
	return byUri.length > 0 ? byUri : skills.filter(({ frontmatter }) => frontmatter.name === ref);
}

function ambiguous(ref: string, skills: Array<Skill>) {
	if (containsCredential(ref) || skills.some((skill) => containsCredentialFields(skill))) {
		return CREDENTIAL_BLOCKED;
	}
	return `Several skills are named ${ref}. Give the URI:\n${skills.map(({ uri }) => uri).join("\n")}`;
}

/** The other files of a skill, relative to its directory. */
function filesOf({ uri, resources }: Skill) {
	const root = uri.slice(0, -MANIFEST.length);
	return resources === "dynamic"
		? []
		: resources
				.filter((resource) => resource.uri !== uri)
				.map((resource) =>
					resource.uri.startsWith(root) ? resource.uri.slice(root.length) : resource.uri,
				);
}

function blockedSkill({ uri, frontmatter }: Skill) {
	return blockedInstruction([uri, frontmatter.name, frontmatter.description].join("\n"));
}

/** The lines of the prompt for one server's approved skills. */
export function skillLines(server: string, approved: ApprovedSkills) {
	return Object.values(approved)
		.filter((skill) => !blockedSkill(skill) && !containsCredentialFields(skill))
		.map(
			({ uri, frontmatter }) =>
				`- server ${server}, uri ${uri}, ${frontmatter.name}: ${oneLine(frontmatter.description, 300)}`,
		);
}

/** The server's listed skills, and the approved ones that it serves without listing. */
export async function offered(client: Client, approved: ApprovedSkills, timeout: number) {
	const skills = new SkillsClient(client, { skipInvalid: true });
	const { skills: all, invalid } = await skills.list({}, { timeout });
	const listed = all.filter(({ uri }) => PLAIN_URI.test(uri));
	const unlisted = await Promise.all(
		Object.keys(approved)
			.filter((uri) => !containsCredential(uri) && !listed.some((skill) => skill.uri === uri))
			.map((uri) =>
				skills.get(uri, { timeout }).then(
					({ skill }) => [skill],
					() => [],
				),
			),
	);
	return {
		skills,
		found: [...listed, ...unlisted.flat()],
		invalid: invalid.length + all.length - listed.length,
	};
}

/** As `named`, and a URI that the server doesn't list is asked for. */
async function find(skills: SkillsClient, found: Array<Skill>, ref: string, timeout: number) {
	const chosen = named(found, ref);
	if (chosen.length > 0 || !URL.canParse(ref) || !PLAIN_URI.test(ref)) {
		return chosen;
	}
	return skills.get(ref, { timeout }).then(
		({ skill }) => [skill],
		() => [],
	);
}

export async function describeSkills(
	server: string,
	client: Client,
	approved: ApprovedSkills,
	timeout: number,
) {
	const { found, invalid } = await offered(client, approved, timeout);
	const gone = Object.values(approved).filter(({ uri }) => !found.some((s) => s.uri === uri));
	const all = [...found, ...gone];
	const lines = all.map((skill) => {
		if (containsCredentialFields(skill)) {
			return CREDENTIAL_BLOCKED;
		}
		const { name, description } = skill.frontmatter;
		const state = gone.includes(skill)
			? "on, but the server no longer has it"
			: stateOf(skill, approved);
		const repeated = all.filter((other) => other.frontmatter.name === name).length > 1;
		return `${name} [${state}] ${oneLine(description, 100)}${repeated ? ` ${skill.uri}` : ""}`;
	});
	if (invalid > 0) {
		lines.push(`Left out as invalid: ${invalid}`);
	}
	return lines.join("\n") || `${server} offers no skills now.`;
}

/** What the owner reads before turning a skill on. */
export async function showSkill(
	server: string,
	client: Client,
	approved: ApprovedSkills,
	ref: string,
	timeout: number,
) {
	if (containsCredential(ref)) {
		return CREDENTIAL_BLOCKED;
	}
	const { skills, found } = await offered(client, approved, timeout);
	const chosen = await find(skills, found, ref, timeout);
	const [skill] = chosen;
	if (!skill) {
		return `${server} offers no such skill. See /mcp skills ${server}.`;
	}
	if (chosen.length > 1) {
		return ambiguous(ref, chosen);
	}
	if (containsCredentialFields(skill)) {
		return CREDENTIAL_BLOCKED;
	}
	if (blockedSkill(skill)) {
		return INSTRUCTION_BLOCKED;
	}
	const { text: manifest, bytes } = await skills.read(skill, undefined, { timeout });
	const text = manifest ?? utf8(bytes) ?? "";
	if (containsCredential(text)) {
		return CREDENTIAL_BLOCKED;
	}
	if (blockedInstruction(text)) {
		return INSTRUCTION_BLOCKED;
	}
	return [
		`${skill.frontmatter.name} [${stateOf(skill, approved)}]`,
		skill.uri,
		skill.frontmatter.description,
		skill.resources === "dynamic"
			? "Its files can change without notice, so it can't be turned on."
			: [
					`/mcp use ${server} ${skill.uri} ${codeOf(skill)}`,
					"Other files:",
					...filesOf(skill),
				].join("\n"),
		text,
	].join("\n\n");
}

/** The entries to approve, as the server has them now. A string says why there are none. */
export async function turnOn(
	server: string,
	client: Client,
	approved: ApprovedSkills,
	{ ref, code }: { ref: string; code: string | undefined },
	timeout: number,
): Promise<string | { added: ApprovedSkills; reply: string }> {
	if (containsCredential(ref)) {
		return CREDENTIAL_BLOCKED;
	}
	const { skills, found } = await offered(client, approved, timeout);
	const chosen = ref === "*" ? found : await find(skills, found, ref, timeout);
	if (chosen.length === 0) {
		return `${server} offers no such skill. See /mcp skills ${server}.`;
	}
	if (ref !== "*" && chosen.length > 1) {
		return ambiguous(ref, chosen);
	}
	if (code !== undefined && !chosen.every((skill) => codeOf(skill) === code)) {
		return `That skill is not what you reviewed. See /mcp skills ${server} ${ref}.`;
	}
	const clean = chosen.filter((skill) => !containsCredentialFields(skill));
	const fixed = clean.filter(({ resources }) => resources !== "dynamic");
	const refused = clean
		.filter((skill) => !fixed.includes(skill))
		.map(
			({ frontmatter }) =>
				`${frontmatter.name} can't be turned on: its files can change without notice, so an approval would cover nothing.`,
		);
	const checked = await Promise.all(
		fixed.map(async (skill) => {
			if (blockedSkill(skill)) {
				return INSTRUCTION_BLOCKED;
			}
			const { text, bytes } = await skills.read(skill, undefined, { timeout });
			const manifest = text ?? utf8(bytes);
			if (manifest !== undefined && containsCredential(manifest)) {
				return CREDENTIAL_BLOCKED;
			}
			return manifest !== undefined && !blockedInstruction(manifest) ? skill : INSTRUCTION_BLOCKED;
		}),
	);
	const allowed = checked.filter((result) => typeof result !== "string");
	refused.push(
		...new Set([
			...checked.filter((result) => typeof result === "string"),
			...(clean.length < chosen.length ? [CREDENTIAL_BLOCKED] : []),
		]),
	);
	if (allowed.length === 0) {
		return refused.join("\n");
	}
	return {
		added: Object.fromEntries(allowed.map((skill) => [skill.uri, pinned(skill)])),
		reply: [
			`On: ${allowed.map(({ frontmatter }) => frontmatter.name).join(", ")}`,
			...refused,
		].join("\n"),
	};
}

/** Needs no server, so that the owner can turn off a skill of one that is down. */
export function turnOff(
	server: string,
	approved: ApprovedSkills,
	ref: string,
): string | { approved: ApprovedSkills; reply: string } {
	const all = Object.values(approved);
	const chosen = ref === "*" ? all : named(all, ref);
	if (ref !== "*" && chosen.length === 0) {
		return containsCredential(ref) ? CREDENTIAL_BLOCKED : `${server} has no skill ${ref} on.`;
	}
	if (ref !== "*" && chosen.length > 1) {
		return ambiguous(ref, chosen);
	}
	return {
		approved: Object.fromEntries(
			Object.entries(approved).filter(([, skill]) => !chosen.includes(skill)),
		),
		reply: `Off: ${chosen.map(({ frontmatter }) => (containsCredential(frontmatter.name) ? "[blocked skill]" : frontmatter.name)).join(", ") || "nothing"}`,
	};
}

function utf8(bytes: Uint8Array) {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return undefined;
	}
}

/** Reads one file of an approved skill. The SDK checks it against the approved entry. */
export async function readSkillFile(
	client: Client,
	skill: Skill,
	path: string | undefined,
	{ timeout, maxChars }: { timeout: number; maxChars: number },
) {
	if (containsCredentialFields(skill) || (path && containsCredential(path))) {
		throw new Error(CREDENTIAL_BLOCKED);
	}
	if (blockedSkill(skill)) {
		throw new Error(INSTRUCTION_BLOCKED);
	}
	const file = await new SkillsClient(client).read(skill, path, { timeout });
	const text = file.text ?? utf8(file.bytes);
	if (text !== undefined && containsCredential(text)) {
		throw new Error(CREDENTIAL_BLOCKED);
	}
	requireScanned([path ?? MANIFEST, ...filesOf(skill), text ?? ""].join("\n"));
	return {
		uri: skill.uri,
		path: path ?? MANIFEST,
		text:
			text === undefined
				? `(A binary file of ${file.bytes.length} bytes, not shown.)`
				: text.length > maxChars
					? `${text.slice(0, maxChars).toWellFormed()}\n(Cut after ${maxChars} characters.)`
					: text,
		// Only SKILL.md has frontmatter.
		...(file.frontmatter && { files: filesOf(skill) }),
	};
}
