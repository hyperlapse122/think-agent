import { validate } from "@cfworker/json-schema";
import type { Schema } from "@cfworker/json-schema";
import { z } from "zod";
import { containsCredential, containsCredentialFields } from "./credential-filter.ts";

const MAX_SCHEMA_BYTES = 4096;
const MAX_RESULT_BYTES = 20_000;
const MAX_DEPTH = 16;
const MAX_NODES = 2000;
const encoder = new TextEncoder();
const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);
const jsonStringOrNumber = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/gu;

const count = z.number().int().nonnegative().optional();
const literal = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const common = {
	title: z.string().optional(),
	description: z.string().optional(),
	const: literal.optional(),
	enum: z.array(literal).min(1).optional(),
};
const schemaNode = z.discriminatedUnion("type", [
	z.strictObject({
		...common,
		type: z.literal("object"),
		properties: z.record(z.string(), z.unknown()).optional(),
		required: z.array(z.string()).optional(),
		additionalProperties: z.boolean().optional(),
		minProperties: count,
		maxProperties: count,
	}),
	z.strictObject({
		...common,
		type: z.literal("array"),
		items: z.unknown().optional(),
		minItems: count,
		maxItems: count,
	}),
	z.strictObject({ ...common, type: z.literal("string"), minLength: count, maxLength: count }),
	z.strictObject({
		...common,
		type: z.enum(["number", "integer"]),
		minimum: z.number().optional(),
		maximum: z.number().optional(),
	}),
	z.strictObject({ ...common, type: z.enum(["boolean", "null"]) }),
]);

function decimalValue(token: string): string {
	const negative = token.startsWith("-");
	const [mantissa, exponent = "0"] = (negative ? token.slice(1) : token).toLowerCase().split("e");
	const [whole, fraction = ""] = mantissa.split(".");
	const digits = (whole + fraction).replace(/^0+/u, "");
	if (!digits) {
		return "0";
	}
	const significant = digits.replace(/(?<=[1-9])0+$/u, "");
	const power = Number(exponent) - fraction.length + digits.length - significant.length;
	return `${negative ? "-" : ""}${significant}e${power}`;
}

function hasLosslessNumbers(text: string): boolean {
	// JSON.parse has checked the syntax. Skip whole strings, including escaped quotes.
	for (const [token] of text.matchAll(jsonStringOrNumber)) {
		if (token.startsWith('"')) {
			continue;
		}
		const number = Number(token);
		if (!Number.isFinite(number) || (Number.isInteger(number) && !Number.isSafeInteger(number))) {
			return false;
		}
		const serialized = String(number);
		if (token !== serialized && decimalValue(token) !== decimalValue(serialized)) {
			return false;
		}
	}
	return true;
}

function safeJson(text: string, maxBytes: number): { value: unknown } | undefined {
	if (text.length > maxBytes || encoder.encode(text).byteLength > maxBytes) {
		return undefined;
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!hasLosslessNumbers(text)) {
		return undefined;
	}
	const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
	let nodes = 0;
	while (pending.length) {
		const item = pending.pop();
		if (!item || ++nodes > MAX_NODES || item.depth > MAX_DEPTH) {
			return undefined;
		}
		const { value: entry, depth } = item;
		if (typeof entry === "string" && !entry.isWellFormed()) {
			return undefined;
		}
		if (entry !== null && typeof entry === "object") {
			for (const [key, child] of Object.entries(entry)) {
				if (forbiddenKeys.has(key) || !key.isWellFormed()) {
					return undefined;
				}
				pending.push({ value: child, depth: depth + 1 });
			}
		}
	}
	if (containsCredential(text) || containsCredentialFields(value)) {
		return undefined;
	}
	return { value };
}

function supportedSchema(value: unknown): value is Schema {
	const parsed = schemaNode.safeParse(value);
	if (!parsed.success) {
		return false;
	}
	const node = parsed.data;
	if (node.type === "object") {
		return (
			(!node.required || new Set(node.required).size === node.required.length) &&
			(!node.properties || Object.values(node.properties).every(supportedSchema))
		);
	}
	return node.type !== "array" || node.items === undefined || supportedSchema(node.items);
}

export function readResultSchema(text: string): Schema | undefined {
	const schema = safeJson(text, MAX_SCHEMA_BYTES)?.value;
	return supportedSchema(schema) ? schema : undefined;
}

export function validatedResult(schemaText: string, text: string): string | undefined {
	const schema = readResultSchema(schemaText);
	const result = safeJson(text, MAX_RESULT_BYTES);
	// This vocabulary has no references. Skip the validator's reference index entirely.
	if (schema && result && validate(result.value, schema, "7", {}).valid) {
		const json = JSON.stringify(result.value);
		if (encoder.encode(json).byteLength <= MAX_RESULT_BYTES && !containsCredential(json)) {
			return json;
		}
	}
}
