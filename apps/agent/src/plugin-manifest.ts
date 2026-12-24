import { z } from "zod";
import { hasLosslessNumbers } from "./json-numbers.ts";

export const MAX_PLUGIN_MANIFEST_BYTES = 8 * 1024;
export const MAX_PLUGIN_PAYLOAD_BYTES = 8 * 1024;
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
type JsonFailureCode = "size" | "encoding" | "json" | "duplicate_key";
type JsonResult = { ok: true; value: unknown; text: string } | { ok: false; code: JsonFailureCode };
type PayloadFailureCode = JsonFailureCode | "schema";
type PayloadResult =
	| { ok: true; value: Record<string, string> }
	| { ok: false; code: PayloadFailureCode; message: string };
const payloadMessages = {
	size: "must be at most 8192 bytes.",
	encoding: "must use valid UTF-8.",
	json: "must be a single JSON value.",
	duplicate_key: "contains a duplicate JSON object key.",
	schema: "must match the declared object schema with well-formed strings.",
} satisfies Record<PayloadFailureCode, string>;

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

function parsePluginJson(bytes: Uint8Array, maxBytes: number): JsonResult {
	if (bytes.byteLength > maxBytes) {
		return { ok: false, code: "size" };
	}
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return { ok: false, code: "encoding" };
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return { ok: false, code: "json" };
	}
	if (hasDuplicateKeys(text)) {
		return { ok: false, code: "duplicate_key" };
	}
	return { ok: true, value, text };
}

/** Validates raw manifest bytes before registration. The caller checks registry collisions. */
export function validatePluginManifest(bytes: Uint8Array): ManifestResult {
	const parsed = parsePluginJson(bytes, MAX_PLUGIN_MANIFEST_BYTES);
	if (!parsed.ok) {
		return failure(parsed.code);
	}
	const { value, text } = parsed;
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

function matchPayload(
	value: unknown,
	schema: PluginManifest["input"],
): Record<string, string> | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return null;
	}
	const entries: Array<[string, unknown]> = Object.entries(value);
	if (entries.length !== schema.required.length) {
		return null;
	}
	const fields: Record<string, string> = {};
	for (const [name, field] of entries) {
		if (
			!Object.hasOwn(schema.properties, name) ||
			typeof field !== "string" ||
			!field.isWellFormed()
		) {
			return null;
		}
		const { minLength = 0, maxLength } = schema.properties[name];
		const length = Array.from(field).length;
		if (length < minLength || length > maxLength) {
			return null;
		}
		fields[name] = field;
	}
	return fields;
}

function validatePayload(
	bytes: Uint8Array,
	manifest: PluginManifest,
	side: "input" | "output",
): PayloadResult {
	const label = side === "input" ? "Input" : "Output";
	const parsed = parsePluginJson(bytes, MAX_PLUGIN_PAYLOAD_BYTES);
	if (!parsed.ok) {
		return { ok: false, code: parsed.code, message: `${label} ${payloadMessages[parsed.code]}` };
	}
	const value = matchPayload(parsed.value, manifest[side]);
	return value === null
		? { ok: false, code: "schema", message: `${label} ${payloadMessages.schema}` }
		: { ok: true, value };
}

/** Checks the original input bytes against a validated manifest. */
export function validatePluginInput(bytes: Uint8Array, manifest: PluginManifest): PayloadResult {
	return validatePayload(bytes, manifest, "input");
}

/** Checks the original output bytes against a validated manifest. */
export function validatePluginOutput(bytes: Uint8Array, manifest: PluginManifest): PayloadResult {
	return validatePayload(bytes, manifest, "output");
}
