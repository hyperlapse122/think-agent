import { webSearchTool } from "agents/websearch/ai-sdk";
import { WebToolPolicy, WEB_TOOLS_DISABLED, webToolVisible } from "./web-tool-policy.ts";
import type { WebContext } from "./web-tool-policy.ts";
import { bindWebTools, UrlGrants } from "./web.ts";

export const WEB_POLICY_MEDIA = "application/vnd.think-agent.web-policy-smoke+json";
const contexts = ["chat", "report", "delegate"] as const;
const granted = "https://fixture.invalid/admitted";
const ungranted = "https://fixture.invalid/other";
const marker = "Synthetic web policy page";

function requireCheck(condition: unknown): asserts condition {
	if (!condition) {
		throw new Error("Web policy smoke assertion failed");
	}
}

async function refused<T>(call: () => Promise<T>, message: string) {
	try {
		await call();
	} catch (error) {
		return error instanceof Error && error.message === message;
	}
	return false;
}

export function clearWebPolicyFixture({ kv, sql }: DurableObjectStorage) {
	for (const [key] of kv.list({ prefix: "web-tools:" })) {
		kv.delete(key);
	}
	sql.exec("DROP TABLE IF EXISTS allowed_urls");
}

export async function exerciseWebPolicy({ kv, sql }: DurableObjectStorage) {
	let policy = new WebToolPolicy(kv);
	const grants = new UrlGrants(sql);
	grants.setUp();
	grants.allow([granted]);

	let searches = 0;
	let fetches = 0;
	const tools = (context: WebContext) =>
		bindWebTools(
			{
				search: webSearchTool({
					source: {
						async search({ query }) {
							searches++;
							return { items: [], metadata: { query, requestId: "fixture", latencyMs: 0 } };
						},
					},
				}),
				page: {
					async fetch({ url }) {
						fetches++;
						requireCheck(url === granted);
						return {
							url,
							finalUrl: url,
							status: 200,
							contentType: "text/plain",
							via: "text",
							content: marker,
							totalChars: marker.length,
							headers: { "content-type": "text/plain" },
							bytes: marker.length,
							redirects: [],
						};
					},
				},
			},
			grants,
			() => policy.enabled(context),
		);
	const advertised = contexts.map((context) => ({ context, tools: tools(context) }));
	const visible = (disabled?: WebContext) => {
		for (const { context, tools } of advertised) {
			const names = Object.keys(tools).filter((name) =>
				webToolVisible(name, policy.enabled(context)),
			);
			requireCheck(names.join(",") === (context === disabled ? "" : "web_search,web_fetch"));
		}
	};
	const options = {};
	const denyStale = async (bound: ReturnType<typeof tools>) => {
		const before = searches + fetches;
		requireCheck(
			await refused(() => bound.web_search.execute({ query: marker }, options), WEB_TOOLS_DISABLED),
		);
		requireCheck(
			await refused(() => bound.web_fetch.execute({ url: granted }, options), WEB_TOOLS_DISABLED),
		);
		requireCheck(searches + fetches === before);
	};
	const exactGrants = () => {
		const urls = sql.exec("SELECT url FROM allowed_urls").toArray();
		requireCheck(urls.length === 1 && urls[0]?.url === granted);
	};

	visible();
	for (const { context, tools: bound } of advertised) {
		const disable = `/web_tools disable ${context}`;
		const restore = `/web_tools restore ${context}`;
		requireCheck(policy.command(disable, 2) === `${context} — disabled`);
		visible(context);
		await denyStale(bound);

		policy = new WebToolPolicy(kv);
		requireCheck(policy.command(restore, 2).includes("already handled or expired"));
		visible(context);
		await denyStale(bound);
		exactGrants();

		requireCheck(policy.command(restore, 3) === `${context} — default`);
		policy = new WebToolPolicy(kv);
		requireCheck(policy.command(disable, 2).includes("already handled or expired"));
		visible();
		const before = fetches;
		requireCheck(
			await refused(
				() => bound.web_fetch.execute({ url: ungranted }, options),
				"Only exact URLs from the owner or web_search results can be fetched.",
			),
		);
		requireCheck(fetches === before);
		requireCheck((await bound.web_fetch.execute({ url: granted }, options)).content === marker);
		requireCheck(fetches === before + 1);
		const searchesBefore = searches;
		requireCheck((await bound.web_search.execute({ query: marker }, options)).items.length === 0);
		requireCheck(searches === searchesBefore + 1);
		exactGrants();
	}
	return true;
}
