import { describe, expect, it } from "vite-plus/test";
import { MAX_PLUGIN_MANIFEST_BYTES, validatePluginManifest } from "../src/plugin-manifest.ts";

const encoder = new TextEncoder();
const input = {
	type: "object",
	properties: { text: { type: "string", maxLength: 1024 } },
	required: ["text"],
	additionalProperties: false,
};
const output = {
	type: "object",
	properties: { count: { type: "string", minLength: 1, maxLength: 4 } },
	required: ["count"],
	additionalProperties: false,
};
const manifest = {
	id: "word-count",
	version: "1.0.0",
	description: "Count words in a supplied string.",
	capabilities: ["transform"],
	input,
	output,
};
const json = JSON.stringify(manifest);
const check = (value: unknown) => validatePluginManifest(encoder.encode(JSON.stringify(value)));

describe("offline plugin manifests in the Worker", () => {
	it("accepts the word-count contract and returns its typed manifest", () => {
		expect(check(manifest)).toEqual({ ok: true, manifest });
	});

	it("decodes escaped keys, accepts Unicode text and keeps object key scopes independent", () => {
		const escaped = JSON.stringify({
			...manifest,
			description: '예시 "a": {"b":"c"}',
			output: input,
		}).replace('"id":', String.raw`"\u0069d":`);
		expect(validatePluginManifest(encoder.encode(escaped))).toMatchObject({ ok: true });
	});

	it("accepts the byte limit and rejects the first excess UTF-8 byte", () => {
		const chars = 100;
		const description = manifest.description + "é".repeat(chars);
		const padded = JSON.stringify({ ...manifest, description }).padEnd(
			MAX_PLUGIN_MANIFEST_BYTES - chars,
		);
		const bytes = encoder.encode(padded);
		expect(bytes.byteLength).toBe(8192);
		expect(validatePluginManifest(bytes)).toMatchObject({ ok: true });
		expect(validatePluginManifest(encoder.encode(padded + " "))).toMatchObject({
			ok: false,
			code: "size",
		});
	});

	it("rejects malformed UTF-8 and malformed or non-JSON manifest syntax", () => {
		const malformed = encoder.encode(json);
		malformed[json.indexOf("Count words")] = 0xff;
		expect(validatePluginManifest(malformed)).toMatchObject({ ok: false, code: "encoding" });
		for (const raw of [json + " {}", json.slice(0, -1) + ",}", "// comment\n" + json]) {
			expect(validatePluginManifest(encoder.encode(raw))).toMatchObject({
				ok: false,
				code: "json",
			});
		}
	});

	it.each([
		json.replace('"id":', '"id":"other","id":'),
		json.replace('"id":', String.raw`"\u0069d":"other","id":`),
		json.replace('"maxLength":1024', '"maxLength":1,"maxLength":1024'),
		json.replace('"properties":{"text":', String.raw`"properties":{"\u0074ext":{},"text":`),
	])("rejects duplicate object keys before normalization", (raw) => {
		expect(validatePluginManifest(encoder.encode(raw))).toMatchObject({
			ok: false,
			code: "duplicate_key",
		});
	});

	it("rejects fractional bounds that JSON would round to an integer", () => {
		const raw = json.replace('"maxLength":1024', '"maxLength":1024.00000000000001');
		expect(validatePluginManifest(encoder.encode(raw))).toMatchObject({
			ok: false,
			code: "number",
		});
	});

	it.each(["Word-Count", "word_count", "word/count", "word--count", "word-count\n", "constructor"])(
		"rejects unsafe plugin ID %j",
		(id) => {
			expect(check({ ...manifest, id })).toMatchObject({ ok: false, code: "id" });
		},
	);

	it.each([
		{ capabilities: [] },
		{ capabilities: ["network"] },
		{ capabilities: ["transform", "network"] },
		{ capabilities: ["transform", "transform"] },
		{ capabilities: "transform" },
	])("rejects capability value $capabilities", ({ capabilities }) => {
		expect(check({ ...manifest, capabilities })).toMatchObject({
			ok: false,
			code: "capabilities",
		});
	});

	it.each([
		{ ...manifest, permissions: ["sentinel"] },
		{ ...manifest, version: undefined },
		["sentinel"],
		null,
	])("rejects extra or missing top-level fields", (value) => {
		expect(check(value)).toMatchObject({ ok: false, code: "manifest" });
	});

	const invalidSchemas: Array<unknown> = [
		{ ...input, additionalProperties: true },
		{ ...input, additionalProperties: undefined },
		{ ...input, required: [] },
		{ ...input, required: ["text", "text"] },
		{ ...input, required: ["other"] },
		{ ...input, required: ["text", "other"] },
		{ ...input, patternProperties: {} },
		{ ...input, $ref: "#/$defs/input" },
		{ ...input, properties: { text: { type: "string" } } },
		{ ...input, properties: { text: { type: "string", maxLength: 8193 } } },
		{ ...input, properties: { text: { type: "string", maxLength: -1 } } },
		{ ...input, properties: { text: { type: "string", maxLength: 1.5 } } },
		{ ...input, properties: { text: { type: "string", minLength: 2, maxLength: 1 } } },
		{ ...input, properties: { text: { type: "string", maxLength: 1, pattern: "." } } },
		{ ...input, properties: { text: { type: "array", maxLength: 1 } } },
		{ ...input, properties: { ...input.properties, ["__proto__"]: {} } },
		{ ...input, properties: { constructor: input.properties.text }, required: ["constructor"] },
		{ ...input, properties: { "bad/name": input.properties.text }, required: ["bad/name"] },
	];
	it.each(invalidSchemas.map((schema) => ({ schema })))(
		"rejects unsupported or open schema %# on both sides",
		({ schema }) => {
			expect(check({ ...manifest, input: schema })).toMatchObject({ ok: false, code: "input" });
			expect(check({ ...manifest, output: schema })).toMatchObject({ ok: false, code: "output" });
		},
	);

	it("rejects unsafe metadata without including submitted text in diagnostics", () => {
		expect(check({ ...manifest, version: " " })).toMatchObject({ ok: false, code: "version" });
		expect(check({ ...manifest, description: "sentinel\u0000" })).toMatchObject({
			ok: false,
			code: "description",
		});
		for (const raw of [
			'{ "sentinel": ',
			json.replace('"id":', '"sentinel":1,"sentinel":2,"id":'),
			JSON.stringify({ ...manifest, capabilities: ["sentinel"] }),
			JSON.stringify({ ...manifest, unexpected: "sentinel" }),
			JSON.stringify({ ...manifest, output: { sentinel: true } }),
		]) {
			const result = validatePluginManifest(encoder.encode(raw));
			expect(result.ok).toBe(false);
			expect(JSON.stringify(result)).not.toContain("sentinel");
		}
	});
});
