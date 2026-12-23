import { webFetchTool } from "agents/webfetch/ai-sdk";
import { webSearchTool } from "agents/websearch/ai-sdk";
import { createBrowserWebFetch } from "./web-fetch.ts";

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
		return (text.match(/\bhttps?:\/\/[^\s<>"]+/giu) ?? []).filter((url) => this.has(url));
	}
}

export function fetchPageTool(env: Env) {
	return webFetchTool({ source: createBrowserWebFetch({ browser: env.BROWSER, ai: env.AI }) });
}

export function webTools(env: Env, grants: UrlGrants) {
	const fetchPage = fetchPageTool(env);
	const search = webSearchTool({
		binding: env.AI,
		gateway: env.AI_GATEWAY_ID,
		provider: "exa",
		// Naming the alias makes a missing key fail, instead of billing AI Gateway credits.
		byokAlias: "default",
	});
	return {
		web_search: {
			...search,
			execute: async (...args: Parameters<typeof search.execute>) => {
				const result = await search.execute(...args);
				grants.allow(result.items.map((item) => item.url));
				return result;
			},
		},
		web_fetch: {
			...fetchPage,
			execute: async (...args: Parameters<typeof fetchPage.execute>) => {
				if (!grants.has(args[0].url)) {
					throw new Error("Only exact URLs from the owner or web_search results can be fetched.");
				}
				return fetchPage.execute(...args);
			},
		},
	};
}
