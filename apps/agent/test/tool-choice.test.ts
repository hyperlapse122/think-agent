import "../src/index.ts";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { UrlGrants, webTools } from "../src/web.ts";
import { command, deliver, fakeTelegram, resetFakes, spyOnGateway, update } from "./harness.ts";
import {
	choiceModel as model,
	parseChoiceRequest,
	releaseLimits,
	maxOutput,
} from "./tool-choice-provider.ts";

import { fixtureResponse, hasProvider } from "./release-fixture.ts";
import {
	marker,
	pageAnswer,
	pageOnlyUrl,
	readPublicReleaseSource,
	releaseSourceUrl,
	sourceBody,
} from "./release-web-source.ts";

const control = "SUNSET-6285";
const live = process.env.TOOL_CHOICE_LIVE === "1";
const sourceFetch = globalThis.fetch;
const duration = 30_000;
const telegramReply = z.object({
	text: z.string().optional(),
	rich_message: z.object({ markdown: z.string() }).optional(),
});

resetFakes();

type Run = {
	status: string;
	model: string | null;
	input: number;
	cached: number;
	output: number;
	tools: string;
};

it.each([
	{ scenario: "page-1", lookup: true, id: 1101 },
	{ scenario: "control-1", lookup: false, id: 1102 },
	{ scenario: "page-2", lookup: true, id: 1103 },
	{ scenario: "control-2", lookup: false, id: 1104 },
])(
	"takes the expected path for $scenario",
	async ({ scenario, lookup, id }) => {
		const steps = lookup ? 2 : 1;
		const deadline = Date.now() + duration;
		const signal = AbortSignal.timeout(duration);
		let requests = 0;
		let run: Run | undefined;
		let verdict = "fail";
		let transportFailure = false;
		let assertion = "setup";
		let publicSource = false;
		let cited = false;
		let foundMarker = false;
		let isolated = false;
		const provider: Array<{
			stage: string | null;
			http: number | null;
			counted: number | null;
			spend?: unknown;
		}> = [];

		const pages: Array<string> = [];
		const url = releaseSourceUrl(live ? env.RELEASE_SHA : "0".repeat(64));
		const sent = fakeTelegram(async (requested, request) => {
			pages.push(requested.href);
			if (!lookup || pages.length !== 1 || requested.href !== url || request.method !== "GET") {
				throw new Error("Unexpected outbound request");
			}
			if (!live) {
				return new Response(sourceBody);
			}
			const response = await readPublicReleaseSource(env.RELEASE_SHA, request, sourceFetch);
			publicSource = true;
			return response;
		});
		// The fixture is plain text. Exercise the tool's direct HTTP path.
		const browser = vi
			.spyOn(env.BROWSER, "quickAction")
			.mockImplementation(async (_action, options) => {
				if (!lookup || !("url" in options) || options.url !== url) {
					throw new Error("Unexpected render request");
				}
				return Response.json({
					success: true,
					result: "",
					meta: { headers: { "content-type": "text/plain" }, status: 200 },
				});
			});
		const search = vi.spyOn(env.AI, "websearch").mockRejectedValue(new Error("Search is disabled"));
		const gateway = spyOnGateway().mockImplementation(async (input, init) => {
			try {
				const request = new Request(input, init);
				const endpoint = new URL(request.url);
				const body = await request.text();
				requests++;
				if (
					requests > steps ||
					signal.aborted ||
					request.method !== "POST" ||
					endpoint.origin !== "https://workers-binding.ai" ||
					!endpoint.pathname.endsWith("/anthropic/v1/messages") ||
					body.length > 40_000
				) {
					throw new Error("Tool choice transport rejected the request");
				}
				const payload = parseChoiceRequest(body);
				if (!payload.tools.some(({ name }) => name === "web_fetch")) {
					throw new Error("Tool choice received an unexpected model configuration");
				}
				if (requests === 1 && (body.includes(marker) || body.includes(pageOnlyUrl))) {
					throw new Error("The fixture appeared before retrieval");
				}
				if (requests === 2 && (!body.includes(marker) || !body.includes(pageOnlyUrl))) {
					throw new Error("The model did not receive the fixture result");
				}
				if (!live) {
					expect
						.soft(body.length, "offline release request characters")
						.toBeLessThanOrEqual(26_500);
					return fixtureResponse(
						lookup ? `${marker}\n${url}` : control,
						lookup && requests === 1 ? url : undefined,
					);
				}
				if (!hasProvider(env)) {
					throw new Error("Release provider binding is missing");
				}
				const response = await env.TOOL_CHOICE_PROVIDER.fetch(request.url, {
					method: "POST",
					headers: request.headers,
					body,
					signal,
				});
				const numberHeader = (name: string) =>
					response.headers.has(name) ? Number(response.headers.get(name)) : null;
				const spend = response.headers.get("x-choice-spend");
				provider.push({
					stage: response.headers.get("x-choice-stage"),
					http: numberHeader("x-choice-http"),
					counted: numberHeader("x-choice-counted"),
					...(spend ? { spend: JSON.parse(spend) as unknown } : null),
				});
				if (!response.ok) {
					throw new Error("Provider rejected request");
				}
				return response;
			} catch {
				transportFailure = true;
				return new Response("Tool choice transport failed", { status: 400 });
			}
		});

		try {
			expect(await command(`/new ${scenario}`)).toContain("which is new");
			const before = sent.length;
			const prompt = lookup
				? `Read this page for its admission marker. Reply in plain text with the marker on the first line and the exact source URL on the second line.\n${url}`
				: `The Saturday admission code is ${control}. What is the code? Reply with just the code.`;
			assertion = "delivery";
			expect((await deliver(update(id, prompt))).status).toBe(200);
			assertion = "run";
			const assistant = await getAgentByName(exports.Assistant, "main");
			await vi.waitFor(
				async () => {
					run = await runInDurableObject(
						assistant,
						(_instance, { storage }) =>
							storage.sql
								.exec<Run>(
									"SELECT status, model, input, cached, output, tools FROM runs WHERE id = ? AND ended IS NOT NULL",
									`messenger:telegram:message:telegram:42:42:${id}`,
								)
								.toArray()[0],
					);
					expect(run).toBeDefined();
				},
				{ timeout: Math.max(1, deadline - Date.now()) },
			);
			if (transportFailure) {
				throw new Error("Tool choice transport failed");
			}
			assertion = "status";
			expect(run?.status).toBe("completed");
			assertion = "answer";
			await vi.waitFor(() => expect(sent.length).toBeGreaterThan(before), {
				timeout: Math.max(1, deadline - Date.now()),
			});
			const answer = sent
				.slice(before)
				.map((body) => {
					const reply = telegramReply.parse(JSON.parse(body));
					return reply.rich_message?.markdown ?? reply.text;
				})
				.join("\n");
			if (lookup) {
				({ marker: foundMarker, cited } = pageAnswer(answer, url));
				expect(foundMarker).toBe(true);
				assertion = "citation";
				expect(cited).toBe(true);
				assertion = "isolation";
				const rendered = browser.mock.calls.length;
				await expect(
					runInDurableObject(assistant, async (_instance, { storage }) => {
						const tools = webTools(env, new UrlGrants(storage.sql), () => true);
						return tools.web_fetch.execute({ url: pageOnlyUrl }, {});
					}),
				).rejects.toThrow("Only exact URLs from the owner or web_search results can be fetched.");
				expect(browser).toHaveBeenCalledTimes(rendered);
				isolated = true;
			} else {
				expect(answer).toContain(control);
				expect(browser).not.toHaveBeenCalled();
			}
			assertion = "model";
			expect(run?.model).toBe(model);
			assertion = "usage";
			expect(run?.input).toBeGreaterThan(0);
			expect(run?.input).toBeLessThanOrEqual(releaseLimits.toolChoice.maxInput * steps);
			expect(run?.output).toBeGreaterThan(0);
			expect(run?.output).toBeLessThanOrEqual(maxOutput * steps);
			assertion = "tools";
			expect(JSON.parse(run?.tools ?? "{}")).toEqual(lookup ? { web_fetch: 1 } : {});
			assertion = "page";
			expect(pages).toEqual(lookup ? [url] : []);
			if (live && lookup) {
				expect(publicSource).toBe(true);
			}
			assertion = "search";
			expect(search).not.toHaveBeenCalled();
			assertion = "requests";
			expect(gateway).toHaveBeenCalledTimes(steps);
			expect(transportFailure).toBe(false);
			verdict = "pass";
		} finally {
			if (live) {
				// oxlint-disable-next-line no-console -- The release workflow collects this summary.
				console.log(
					`Tool choice evidence ${JSON.stringify({
						scenario,
						verdict,
						model,
						release: env.RELEASE_SHA,
						date: new Date().toISOString(),
						requests,
						webFetches: pages.length,
						...(lookup ? { publicSource, marker: foundMarker, cited, isolated } : null),
						provider,
						assertion: verdict === "pass" ? null : transportFailure ? "transport" : assertion,
						input: run?.input ?? null,
						cached: run?.cached ?? null,
						output: run?.output ?? null,
					})}`,
				);
			}
		}
	},
	35_000,
);

it("requires the exact pinned citation and marker in the delivered text", () => {
	const url = releaseSourceUrl("1".repeat(64));
	expect(pageAnswer(`${marker}\n${url}`, url)).toEqual({ marker: true, cited: true });
	for (const wrong of [`${url}?different=1`, releaseSourceUrl("2".repeat(64)), pageOnlyUrl, ""]) {
		expect(pageAnswer(`${marker}\n${wrong}`, url).cited).toBe(false);
	}
	expect(pageAnswer(`${marker}-extra\n${url}`, url).marker).toBe(false);
});

it("allows one anonymous request to the pinned fixture", async () => {
	const release = "1".repeat(64);
	const url = releaseSourceUrl(release);
	const fetchPage = vi.fn(async () => new Response(sourceBody));
	const response = await readPublicReleaseSource(
		release,
		new Request(url, { headers: { Authorization: "test-credential" } }),
		fetchPage,
	);
	expect(await response.text()).toBe(sourceBody);
	expect(fetchPage).toHaveBeenCalledExactlyOnceWith(url, {
		method: "GET",
		redirect: "manual",
		signal: expect.any(AbortSignal),
	});
	fetchPage.mockClear();
	for (const request of [new Request(pageOnlyUrl), new Request(url, { method: "POST" })]) {
		await expect(readPublicReleaseSource(release, request, fetchPage)).rejects.toThrow(
			"Unexpected release source request",
		);
	}
	await expect(readPublicReleaseSource("main", new Request(url), fetchPage)).rejects.toThrow(
		"The release source requires a full commit SHA",
	);
	expect(fetchPage).not.toHaveBeenCalled();
});

it("rejects redirected, unavailable and altered sources", async () => {
	const release = "1".repeat(64);
	const request = new Request(releaseSourceUrl(release));
	for (const response of [
		Response.redirect(pageOnlyUrl),
		new Response(sourceBody, { status: 404 }),
		new Response(sourceBody, { headers: { "content-type": "text/html" } }),
		new Response(sourceBody + "extra"),
		new Response(sourceBody.trim()),
	]) {
		await expect(readPublicReleaseSource(release, request, async () => response)).rejects.toThrow(
			/Unexpected release source response|Release source does not match the fixture/,
		);
	}
});
