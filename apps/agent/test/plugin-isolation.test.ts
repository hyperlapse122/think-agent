import { env } from "cloudflare:workers";
import { expect, inject, it } from "vite-plus/test";
import { z } from "zod";
import {
	MAX_PLUGIN_PAYLOAD_BYTES,
	validatePluginInput,
	validatePluginManifest,
	validatePluginOutput,
} from "../src/plugin-manifest.ts";

const syntheticUrl = "https://plugin.invalid/invoke";
const encoder = new TextEncoder();
const jsonHeaders = { "content-type": "application/json" };

const manifestResult = validatePluginManifest(
	encoder.encode(
		JSON.stringify({
			id: "word-count",
			version: "1.0.0",
			description: "Count words in a supplied string.",
			capabilities: ["transform"],
			input: {
				type: "object",
				properties: { text: { type: "string", maxLength: 1024 } },
				required: ["text"],
				additionalProperties: false,
			},
			output: {
				type: "object",
				properties: { count: { type: "string", minLength: 1, maxLength: 4 } },
				required: ["count"],
				additionalProperties: false,
			},
		}),
	),
);
if (!manifestResult.ok) {
	throw new Error(manifestResult.message);
}
const { manifest } = manifestResult;

const wordCount = String.raw`
	let calls = 0;
	export default {
		async fetch(request) {
			if (++calls > 1) return new Response("reused fixture", { status: 409 });
			const { text } = await request.json();
			return Response.json({ count: String((text.match(/\S+/gu) ?? []).length) });
		},
	};
`;

const ambientProbe = `
	import { env as importedEnv } from "cloudflare:workers";
	export default {
		async fetch(request, env, ctx) {
			const stored = await env.SOUL?.get("plugin-fixture");
			const callback = await env.HOST_CALLBACK?.fetch("https://callback.invalid/probe");
			return Response.json({
				envKeys: Reflect.ownKeys(env).map(String).sort(),
				importKeys: Reflect.ownKeys(importedEnv).map(String).sort(),
				secret: importedEnv.HOST_SECRET ?? null,
				stored: (await stored?.text()) ?? null,
				callback: (await callback?.text()) ?? null,
				hostExport: typeof ctx.exports?.HOST_CALLBACK,
				hostGlobal: globalThis.PLUGIN_FIXTURE_HOST_GLOBAL ?? null,
				processSecret: globalThis.process?.env?.HOST_SECRET ?? null,
				osCanary: globalThis.process?.env?.PLUGIN_FIXTURE_OS_CANARY ?? null,
				headers: Object.fromEntries(request.headers),
			});
		},
	};
`;

const logProbe = `
	export default {
		async fetch(request) {
			const { text } = await request.json();
			console.log("plugin-isolation dynamic stdout " + text);
			console.warn("plugin-isolation dynamic stderr " + text);
			return Response.json({ count: "2" });
		},
	};
`;

function workerCode(source: string): WorkerLoaderWorkerCode {
	return {
		compatibilityDate: "2026-12-16",
		mainModule: "plugin.js",
		modules: { "plugin.js": source },
		env: {},
		globalOutbound: null,
		limits: { cpuMs: 10, subRequests: 1 },
	};
}

function egressProbe(protocol: "http" | "tcp", address: string) {
	const target = JSON.stringify(address);
	const probe =
		protocol === "http"
			? `return new Response(await (await fetch(${target}, { redirect: "manual" })).text());`
			: `
				const socket = connect(${target});
				void socket.closed.catch(() => {});
				await socket.opened;
				return new Response(await new Response(socket.readable).text());
			`;
	return `
		import { connect } from "cloudflare:sockets";
		export default {
			async fetch() {
				try {
					${probe}
				} catch {
					return new Response("blocked", { status: 403 });
				}
			},
		};
	`;
}

function post(bytes: Uint8Array<ArrayBuffer>, headers: HeadersInit = jsonHeaders) {
	return new Request(syntheticUrl, { method: "POST", headers, body: bytes, redirect: "manual" });
}

async function readBoundedBody(body: ReadableStream<Uint8Array>) {
	const reader = body.getReader();
	const bytes = new Uint8Array(MAX_PLUGIN_PAYLOAD_BYTES);
	let length = 0;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) {
				return bytes.subarray(0, length);
			}
			if (length + chunk.value.byteLength > bytes.byteLength) {
				void reader.cancel().catch(() => {});
				return null;
			}
			bytes.set(chunk.value, length);
			length += chunk.value.byteLength;
		}
	} finally {
		reader.releaseLock();
	}
}

async function invoke(rawInput: string, source = wordCount) {
	const bytes = encoder.encode(rawInput);
	const input = validatePluginInput(bytes, manifest);
	if (!input.ok) {
		return { kind: "invalid-input", code: input.code };
	}

	try {
		const worker = env.LOADER.load(workerCode(source)).getEntrypoint();
		const response = await worker.fetch(post(bytes));
		const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
		if (!response.ok || mediaType !== "application/json" || !response.body) {
			void response.body?.cancel().catch(() => {});
			return { kind: "invalid-response" };
		}
		const outputBytes = await readBoundedBody(response.body);
		if (!outputBytes) {
			return { kind: "invalid-output", code: "size" };
		}
		const output = validatePluginOutput(outputBytes, manifest);
		return output.ok
			? { kind: "ok", value: output.value }
			: { kind: "invalid-output", code: output.code };
	} catch {
		return { kind: "worker-error" };
	}
}

const twoWords = '{"text":"two words"}';
const counted = { kind: "ok", value: { count: "2" } };

it("returns a validated word count from two fresh loads and detects reuse of a single stub", async () => {
	expect(await invoke(twoWords)).toEqual(counted);
	expect(await invoke(twoWords)).toEqual(counted);
	const reused = env.LOADER.load(workerCode(wordCount)).getEntrypoint();
	expect(await (await reused.fetch(post(encoder.encode(twoWords)))).json()).toEqual({ count: "2" });
	const second = await reused.fetch(post(encoder.encode(twoWords)));
	expect(second.status).toBe(409);
	expect(await second.text()).toBe("reused fixture");
});

it("excludes host bindings, callback, storage, globals, and inbound headers", async () => {
	if (!("HOST_SECRET" in env) || !("HOST_CALLBACK" in env)) {
		throw new Error("Host canaries must be configured");
	}
	await env.SOUL.put("plugin-fixture", "synthetic-stored-value");
	Object.defineProperty(globalThis, "PLUGIN_FIXTURE_HOST_GLOBAL", {
		value: "synthetic-host-global",
		configurable: true,
	});
	try {
		expect(await (await env.SOUL.get("plugin-fixture"))?.text()).toBe("synthetic-stored-value");
		const bytes = encoder.encode(twoWords);
		const inboundHeaders = {
			...jsonHeaders,
			authorization: "Bearer synthetic-header",
			cookie: "fixture=synthetic-cookie",
		};
		const code = workerCode(ambientProbe);
		const isolated = env.LOADER.load(code).getEntrypoint();
		expect(await (await isolated.fetch(post(bytes))).json()).toEqual({
			envKeys: [],
			importKeys: [],
			secret: null,
			stored: null,
			callback: null,
			hostExport: "undefined",
			hostGlobal: null,
			processSecret: null,
			osCanary: null,
			headers: { ...jsonHeaders, "content-length": String(bytes.byteLength) },
		});

		const control = env.LOADER.load({
			...code,
			env: { HOST_SECRET: env.HOST_SECRET, HOST_CALLBACK: env.HOST_CALLBACK },
		}).getEntrypoint();
		const observed = await control.fetch(post(bytes, inboundHeaders));
		expect(await observed.json()).toMatchObject({
			envKeys: ["HOST_CALLBACK", "HOST_SECRET"],
			importKeys: ["HOST_CALLBACK", "HOST_SECRET"],
			secret: "synthetic-host-secret",
			callback: "synthetic-host-callback",
			headers: inboundHeaders,
		});
		expect(Object.getOwnPropertyDescriptor(globalThis, "PLUGIN_FIXTURE_HOST_GLOBAL")).toMatchObject(
			{
				value: "synthetic-host-global",
			},
		);
	} finally {
		Reflect.deleteProperty(globalThis, "PLUGIN_FIXTURE_HOST_GLOBAL");
		await env.SOUL.delete("plugin-fixture");
	}
});

it("rejects invalid input, untrusted results, and raw exceptions", async () => {
	const alwaysCounts = 'export default { fetch: () => Response.json({ count: "2" }) };';
	expect(await invoke(twoWords, alwaysCounts)).toEqual(counted);
	expect(await invoke('{"text":2}', alwaysCounts)).toEqual({
		kind: "invalid-input",
		code: "schema",
	});

	expect(
		await invoke(
			twoWords,
			`
		export default { fetch: () => new Response('{"count":"2","count":"3"}', {
			headers: { "content-type": "application/json" },
		}) };
	`,
		),
	).toEqual({ kind: "invalid-output", code: "duplicate_key" });
	expect(
		await invoke(
			twoWords,
			`
		export default { fetch: () => new Response("synthetic-metadata", { status: 302 }) };
	`,
		),
	).toEqual({ kind: "invalid-response" });
	expect(
		await invoke(
			'{"text":"synthetic-exception-marker"}',
			`
		export default {
			async fetch(request) {
				const { text } = await request.json();
				throw new Error(text);
			},
		};
	`,
		),
	).toEqual({ kind: "worker-error" });
	expect(
		await invoke(
			twoWords,
			`
		export default {
			fetch() {
				const bytes = new TextEncoder().encode(" ".repeat(${MAX_PLUGIN_PAYLOAD_BYTES}));
				const body = new ReadableStream({
					start(controller) {
						controller.enqueue(bytes);
						controller.enqueue(bytes);
						controller.close();
					},
				});
				return new Response(body, { headers: { "content-type": "application/json" } });
			},
		};
	`,
		),
	).toEqual({ kind: "invalid-output", code: "size" });
});

it("keeps console output out of the validated result", async () => {
	expect(await invoke('{"text":"synthetic log-marker"}', logProbe)).toEqual(counted);
});

function transform(operation: string, rawInput: string) {
	if (operation !== "word-count") {
		return { kind: "unknown-operation" };
	}
	const input = validatePluginInput(encoder.encode(rawInput), manifest);
	if (!input.ok) {
		return { kind: "invalid-input", code: input.code };
	}
	const count = String((input.value.text.match(/\S+/gu) ?? []).length);
	const output = validatePluginOutput(encoder.encode(JSON.stringify({ count })), manifest);
	return output.ok
		? { kind: "ok", value: output.value }
		: { kind: "invalid-output", code: output.code };
}

it("runs only the declarative word counter", () => {
	expect(transform("word-count", '{"text":"synthetic-private-valid words"}')).toEqual(counted);
	expect(transform("word-count", '{"text":""}')).toEqual({ kind: "ok", value: { count: "0" } });
	expect(transform("word-count", '{"text":["synthetic-private-invalid"]}')).toEqual({
		kind: "invalid-input",
		code: "schema",
	});
	expect(transform('console.log("synthetic-private-operation")', twoWords)).toEqual({
		kind: "unknown-operation",
	});
	// oxlint-disable-next-line no-console -- Prove the parent also observes the host test console.
	console.log("declarative fixture completed");
});

const hitCounts = z.object({ http: z.number(), tcp: z.number() });

it.each(["http", "tcp"] as const)(
	"denies %s egress before it reaches a loopback sentinel",
	async (protocol) => {
		const { http, tcp } = inject("pluginSentinels");
		const hits = async () => hitCounts.parse(await (await fetch(`${http}/hits`)).json());
		const before = await hits();
		const code = workerCode(egressProbe(protocol, protocol === "http" ? `${http}/probe` : tcp));
		const denied = await env.LOADER.load(code).getEntrypoint().fetch(syntheticUrl);
		const deniedBody = await denied.text();
		const afterDenied = await hits();

		// Match the tested configuration except for outbound access. The same probe must reach the sentinel.
		const { globalOutbound: _blocked, ...controlCode } = code;
		const control = await env.LOADER.load(controlCode).getEntrypoint().fetch(syntheticUrl);
		expect(control.status).toBe(200);
		expect(await control.text()).toBe(`${protocol}-sentinel`);
		expect(await hits()).toEqual({
			http: before.http + Number(protocol === "http"),
			tcp: before.tcp + Number(protocol === "tcp"),
		});
		expect(afterDenied).toEqual(before);
		expect(denied.status).toBe(403);
		expect(deniedBody).toBe("blocked");
	},
);
