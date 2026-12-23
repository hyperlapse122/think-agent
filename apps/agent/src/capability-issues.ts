import { z } from "zod";
import { capabilityGapSchema } from "./capability-gap.ts";

import type { McpCall } from "./mcp.ts";

type GitHub = (tool: "list_issues" | "issue_write", input: McpCall["input"]) => Promise<string>;
const repository = { owner: "hyperlapse122", repo: "think-agent" };
const markerPrefix = "Agent capability: ";
const openLimit = 5;
const issuePage = z.object({
	issues: z.array(
		z.object({
			number: z.number().int().positive(),
			title: z.string(),
			body: z.string().nullish(),
			state: z
				.string()
				.toLowerCase()
				.pipe(z.enum(["open", "closed"])),
		}),
	),
	pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
});

function publicIssueUrl(url: string) {
	if (!/^https:\/\/github\.com\/hyperlapse122\/think-agent\/issues\/[1-9]\d*$/u.test(url)) {
		throw new Error("GitHub returned an invalid issue URL.");
	}
	return url;
}

function normalizedWords(text: string) {
	return (text.toLowerCase().match(/[a-z0-9]+/gu) ?? []).map((word) =>
		word.replace(/(?<!s)s$/u, ""),
	);
}

export async function fileCapabilityIssue(github: GitHub, gap: unknown): Promise<string> {
	const parsed = capabilityGapSchema.safeParse(gap);
	if (!parsed.success) {
		throw new Error("Invalid capability gap.");
	}
	const { action, object, reason } = parsed.data;
	const need = `${action} ${object}`;
	const marker = `${markerPrefix}${need}`;
	const words = normalizedWords(need);
	const phrase = ` ${words.join(" ")} `;
	let open = 0;
	let after: string | undefined;
	const cursors = new Set<string>();
	for (;;) {
		const result = await github("list_issues", {
			...repository,
			perPage: 10,
			...(after && { after }),
		});
		const { issues, pageInfo } = issuePage.parse(JSON.parse(result));
		for (const issue of issues) {
			const marked = issue.body?.startsWith(markerPrefix);
			const title = normalizedWords(issue.title);
			if (
				issue.body?.split("\n", 1)[0] === marker ||
				words.every((word) => title.includes(word)) ||
				(!marked && issue.body && ` ${normalizedWords(issue.body).join(" ")} `.includes(phrase))
			) {
				return `https://github.com/hyperlapse122/think-agent/issues/${issue.number}`;
			}
			if (marked && issue.state === "open") {
				open += 1;
			}
		}
		if (!pageInfo.hasNextPage) {
			break;
		}
		if (!pageInfo.endCursor || cursors.has(pageInfo.endCursor)) {
			throw new Error("Invalid GitHub pagination.");
		}
		after = pageInfo.endCursor;
		cursors.add(after);
	}
	if (open >= openLimit) {
		throw new Error(`There are already ${openLimit} open capability issues.`);
	}

	const created = await github("issue_write", {
		...repository,
		method: "create",
		title: `Add capability to ${need}`,
		body: [
			marker,
			`## Problem\nThe agent cannot ${need}.`,
			`## Sanitized evidence\n${reason}`,
			`## Expected behavior\nThe agent can ${need} when the owner requests it.`,
			"## Suggested approach\nCheck whether an existing tool can support this operation and connect it through the agent's normal tool permissions.",
			`## Acceptance criteria\n- [ ] The agent can ${need} for an authorized owner request.\n- [ ] The operation follows the agent's permission rules.`,
		].join("\n\n"),
	});
	return publicIssueUrl(z.object({ url: z.string() }).parse(JSON.parse(created)).url);
}
