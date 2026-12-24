import type { WebFetchSource } from "agents/webfetch";
import { webFetchTool } from "agents/webfetch/ai-sdk";
import { webSearchTool } from "agents/websearch/ai-sdk";
import { REPORT_TOOL_DENIED } from "./report-tools.ts";
import { checkToolOutput } from "./tool-output.ts";
import { WEB_TOOLS_DISABLED } from "./web-tool-policy.ts";
import { createBrowserWebFetch } from "./web-fetch.ts";

const READ_TIMEOUT_MS = 30_000;

export function linksIn(text: string) {
	return text.match(/\bhttps?:\/\/[^\s<>"\\]+/giu) ?? [];
}

/** The exact URLs that `web_fetch` may open: from the owner, or from a search result. */
export class UrlGrants {
	constructor(private sql: SqlStorage) {}

	setUp() {
		this.sql.exec("CREATE TABLE IF NOT EXISTS allowed_urls (url TEXT PRIMARY KEY)");
	}

	allow(urls: Array<string>) {
		for (const url of urls) {
			this.sql.exec("INSERT OR IGNORE INTO allowed_urls (url) VALUES (?)", url);
		}
	}

	has(url: string) {
		return this.sql.exec("SELECT 1 FROM allowed_urls WHERE url = ?", url).toArray().length > 0;
	}

	/** The granted URLs that a text names. */
	within(text: string) {
		return linksIn(text).filter((url) => this.has(url));
	}
}

const pageSource = (env: Env) => createBrowserWebFetch({ browser: env.BROWSER, ai: env.AI });

/** Reads a whole page. The `web_fetch` tool gives the model one window of it at a time. */
export function readPage(env: Env, url: string) {
	return pageSource(env).fetch({ url }, { signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
}

export function primarySearch(env: Env) {
	return webSearchTool({
		binding: env.AI,
		gateway: env.AI_GATEWAY_ID,
		provider: "exa",
		// Naming the alias makes a missing key fail, instead of billing AI Gateway credits.
		byokAlias: "default",
	});
}

export function webTools(
	env: Env,
	grants: UrlGrants,
	allowed: () => boolean | Promise<boolean>,
	reportAllowed?: (name: string) => boolean | Promise<boolean>,
) {
	const provider = env.WEB_SEARCH_FALLBACK;
	const fallback =
		provider === "ceramic" || provider === "linkup"
			? webSearchTool({ binding: env.AI, gateway: env.AI_GATEWAY_ID, provider })
			: undefined;
	return bindWebTools(
		{ search: primarySearch(env), page: pageSource(env), fallback },
		grants,
		allowed,
		reportAllowed,
	);
}

export function bindWebTools(
	{
		search,
		page,
		fallback,
	}: {
		search: ReturnType<typeof webSearchTool>;
		page: WebFetchSource;
		fallback?: ReturnType<typeof webSearchTool>;
	},
	grants: UrlGrants,
	allowed: () => boolean | Promise<boolean>,
	reportAllowed?: (name: string) => boolean | Promise<boolean>,
) {
	async function authorize(name: string, signal?: AbortSignal) {
		if (!(await allowed())) {
			throw new Error(WEB_TOOLS_DISABLED);
		}
		if (reportAllowed && !(await reportAllowed(name))) {
			throw new Error(REPORT_TOOL_DENIED);
		}
		signal?.throwIfAborted();
	}
	const fetchPage = webFetchTool({
		source: {
			async fetch(request, options) {
				return checkToolOutput(await page.fetch(request, options));
			},
		},
	});
	const find = async (...args: Parameters<typeof search.execute>) => {
		try {
			return await search.execute(...args);
		} catch (error) {
			if (!fallback) {
				throw error;
			}
			await authorize("web_search", args[1]?.abortSignal);
			console.warn("The first search provider failed");
			return fallback.execute(...args);
		}
	};
	return {
		web_search: {
			...search,
			execute: async (...args: Parameters<typeof search.execute>) => {
				await authorize("web_search", args[1]?.abortSignal);
				const result = await find(...args);
				grants.allow(result.items.map((item) => item.url));
				return result;
			},
		},
		web_fetch: {
			...fetchPage,
			execute: async (...args: Parameters<typeof fetchPage.execute>) => {
				await authorize("web_fetch", args[1]?.abortSignal);
				if (!grants.has(args[0].url)) {
					throw new Error("Only exact URLs from the owner or web_search results can be fetched.");
				}
				return fetchPage.execute(...args);
			},
		},
	};
}
