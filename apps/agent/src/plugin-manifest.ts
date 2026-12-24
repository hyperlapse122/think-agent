import { z } from "zod";
import { hasLosslessNumbers } from "./json-numbers.ts";

export const MAX_PLUGIN_MANIFEST_BYTES = 8 * 1024;
const forbiddenNames = new Set(["__proto__", "constructor", "prototype"]);
const slug = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const fieldName = z
	.string()
	.regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/u)
	.refine((name) => !forbiddenNames.has(name));
const length = z.number().int().min(0).max(MAX_PLUGIN_MANIFEST_BYTES);
const stringSchema = z
	.strictObject({
		type: z.literal("string"),
		maxLength: length,
		minLength: length.optional(),
	})
	.refine(({ minLength = 0, maxLength }) => minLength <= maxLength);
const objectSchema = z
	.strictObject({
		type: z.literal("object"),
		additionalProperties: z.literal(false),
		// Zod records skip __proto__. Reject it before parsing the field definitions.
		properties: z.preprocess(
			(value) =>
				typeof value === "object" && value !== null && Object.hasOwn(value, "__proto__")
					? undefined
					: value,
			z.record(fieldName, stringSchema),
		),
		required: z.array(fieldName),
	})
	.refine(({ required, properties }) => {
		const names = new Set(required);
		return (
			names.size === Object.keys(properties).length &&
			names.size === required.length &&
			required.every((name) => Object.hasOwn(properties, name))
		);
	});
const manifestFields = z.strictObject({
	id: z.string(),
	version: z.string(),
	description: z.string(),
	capabilities: z.unknown(),
	input: z.unknown(),
	output: z.unknown(),
});
const capabilitiesSchema = z.tuple([z.literal("transform")]);
const messages = {
	size: "Manifest must be at most 8192 bytes.",
	encoding: "Manifest must use valid UTF-8.",
	json: "Manifest must be a single JSON value.",
	duplicate_key: "Manifest contains a duplicate JSON object key.",
	number: "Manifest contains a number that cannot be represented exactly.",
	manifest: "Manifest must have exactly id, version, description, capabilities, input, and output.",
	id: "ID must be a lowercase kebab-case slug of at most 57 characters.",
	version: "Version must be a nonblank release string on one line.",
	description: "Description must be nonblank plain text.",
	capabilities: 'Capabilities must be exactly ["transform"].',
	input: "Input must be a closed object schema with required, bounded string fields.",
	output: "Output must be a closed object schema with required, bounded string fields.",
};

export type PluginManifest = Pick<
	z.infer<typeof manifestFields>,
	"id" | "version" | "description"
> & {
	capabilities: z.infer<typeof capabilitiesSchema>;
	input: z.infer<typeof objectSchema>;
	output: z.infer<typeof objectSchema>;
};
type FailureCode = keyof typeof messages;
type ManifestFailure = { ok: false; code: FailureCode; message: string };
type ManifestResult = { ok: true; manifest: PluginManifest } | ManifestFailure;

function failure(code: FailureCode): ManifestFailure {
	return { ok: false, code, message: messages[code] };
}

function hasDuplicateKeys(text: string): boolean {
	// JSON.parse has checked the syntax. A quoted token followed by a colon is an object key.
	const objects: Array<Set<unknown>> = [];
	for (const [token, quoted, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")[ \t\r\n]*(:)?|[{}]/gu)) {
		if (token === "{") {
			objects.push(new Set());
		} else if (token === "}") {
			objects.pop();
		} else if (colon) {
			const key: unknown = JSON.parse(quoted);
			const keys = objects.at(-1);
			if (keys?.has(key)) {
				return true;
			}
			keys?.add(key);
		}
	}
	return false;
}

function isPlainText(text: string): boolean {
	return (
		text.trim().length > 0 &&
		text.isWellFormed() &&
		Array.from(text).every((character) => {
			const code = character.charCodeAt(0);
			return code === 9 || code === 10 || code === 13 || (code >= 32 && (code < 127 || code > 159));
		})
	);
}

/** Validates raw manifest bytes before registration. The caller checks registry collisions. */
export function validatePluginManifest(bytes: Uint8Array): ManifestResult {
	if (bytes.byteLength > MAX_PLUGIN_MANIFEST_BYTES) {
		return failure("size");
	}
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return failure("encoding");
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return failure("json");
	}
	if (hasDuplicateKeys(text)) {
		return failure("duplicate_key");
	}
	if (!hasLosslessNumbers(text)) {
		return failure("number");
	}
	const fields = manifestFields.safeParse(value);
	if (!fields.success) {
		return failure("manifest");
	}
	const { id, version, description } = fields.data;
	if (id.length > 57 || !slug.test(id) || forbiddenNames.has(id)) {
		return failure("id");
	}
	if (!isPlainText(version) || /[\t\n\r\u2028\u2029]/u.test(version)) {
		return failure("version");
	}
	if (!isPlainText(description)) {
		return failure("description");
	}
	const capabilities = capabilitiesSchema.safeParse(fields.data.capabilities);
	if (!capabilities.success) {
		return failure("capabilities");
	}
	const input = objectSchema.safeParse(fields.data.input);
	if (!input.success) {
		return failure("input");
	}
	const output = objectSchema.safeParse(fields.data.output);
	if (!output.success) {
		return failure("output");
	}
	return {
		ok: true,
		manifest: {
			id,
			version,
			description,
			capabilities: capabilities.data,
			input: input.data,
			output: output.data,
		},
	};
}
