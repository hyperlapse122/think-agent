import {
	createDirectWebFetch,
	isPrivateOrLocalHost,
	MAX_WEB_FETCH_URL_LENGTH,
} from "agents/webfetch";
import type { WebFetchPage, WebFetchSource } from "agents/webfetch";
import { z } from "zod";

const HTML_TYPES = new Set(["text/html", "application/xhtml+xml"]);

const rendered = z.object({
	success: z.literal(true),
	result: z.string(),
	meta: z.object({
		status: z.number(),
		title: z.string().optional(),
		headers: z.record(z.string(), z.string()).optional(),
		finalUrl: z.string().optional(),
		redirectChain: z.array(z.object({ url: z.string() })).optional(),
	}),
});
const failed = z.object({ errors: z.array(z.object({ code: z.number().optional() })) });

function canRender(url: string) {
	const parsed = URL.parse(url);
	return (
		parsed !== null &&
		url.length <= MAX_WEB_FETCH_URL_LENGTH &&
		(parsed.protocol === "http:" || parsed.protocol === "https:") &&
		parsed.username === "" &&
		parsed.password === "" &&
		!isPrivateOrLocalHost(parsed.hostname)
	);
}

async function render(browser: BrowserRun, url: string): Promise<WebFetchPage | undefined> {
	const response = await browser.quickAction("markdown", {
		url,
		gotoOptions: { waitUntil: "networkidle2" },
		// Browser Run tries twice, so this is half the wait: a direct fetch must still fit in the tool's 30 s.
		actionTimeout: 10_000,
		// Keeps the next `offset` window on the same rendering of the page.
		cacheTTL: 300,
	});
	const body: unknown = await response.json().catch(() => null);
	if (!response.ok) {
		const codes = failed.safeParse(body).data?.errors.map((error) => error.code);
		console.warn("Browser Run failed", response.status, codes);
		return undefined;
	}
	const { result, meta } = rendered.parse(body);
	const header = meta.headers?.["content-type"];
	const contentType = header?.split(";", 1)[0]?.trim().toLowerCase();
	if (
		result === "" ||
		header === undefined ||
		contentType === undefined ||
		!HTML_TYPES.has(contentType) ||
		meta.headers?.["cf-mitigated"] === "challenge"
	) {
		return undefined;
	}
	return {
		url,
		finalUrl: meta.finalUrl ?? url,
		status: meta.status,
		contentType,
		via: "rendered",
		content: result,
		totalChars: result.length,
		...(meta.title ? { title: meta.title } : null),
		headers: { "content-type": header },
		bytes: new TextEncoder().encode(result).byteLength,
		redirects: meta.redirectChain?.map((hop) => hop.url) ?? [],
	};
}

export function createBrowserWebFetch({
	browser,
	ai,
}: {
	browser: BrowserRun;
	ai: Ai;
}): WebFetchSource {
	const direct = createDirectWebFetch({ binding: ai });
	return {
		async fetch(request, options) {
			const url = request.url.trim();
			if (request.format !== "raw" && canRender(url)) {
				try {
					const page = await render(browser, url);
					if (page) {
						return page;
					}
				} catch {
					// The error can name the URL, so it isn't logged.
					console.warn("Browser Run failed");
				}
			}
			return direct.fetch(request, options);
		},
	};
}
