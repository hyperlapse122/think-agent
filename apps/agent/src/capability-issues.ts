import { z } from "zod";
import { capabilityGapSchema } from "./capability-gap.ts";

const issuesApi = "https://api.github.com/repos/hyperlapse122/think-agent/issues";
const markerPrefix = "<!-- think-agent-capability: ";
const openLimit = 5;

const issueLink = z.object({ html_url: z.string() });
const issueList = z.array(
	issueLink.extend({
		title: z.string(),
		body: z.string().nullish(),
		state: z.enum(["open", "closed"]),
		pull_request: z.unknown().optional(),
	}),
);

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

export async function fileCapabilityIssue(token: string, gap: unknown): Promise<string> {
	const parsed = capabilityGapSchema.safeParse(gap);
	if (!parsed.success) {
		throw new Error("Invalid capability gap.");
	}
	const { action, object, reason } = parsed.data;
	const need = `${action} ${object}`;
	const marker = `${markerPrefix}${action} | ${object} -->`;
	const words = normalizedWords(need);
	const phrase = ` ${words.join(" ")} `;
	const headers = {
		Accept: "application/vnd.github+json",
		Authorization: `Bearer ${token}`,
		"User-Agent": "think-agent",
		"X-GitHub-Api-Version": "2022-11-28",
	};
	let open = 0;
	for (let page = 1; ; page += 1) {
		const response = await fetch(`${issuesApi}?state=all&per_page=100&page=${page}`, {
			headers,
			redirect: "manual",
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) {
			throw new Error(`GitHub issue lookup failed (${response.status}).`);
		}
		const issues = issueList.safeParse(await response.json());
		if (!issues.success) {
			throw new Error("GitHub returned an invalid issue list.");
		}
		for (const issue of issues.data) {
			if (issue.pull_request) {
				continue;
			}
			const marked = issue.body?.startsWith(markerPrefix);
			const title = normalizedWords(issue.title);
			if (
				issue.body?.startsWith(marker) ||
				words.every((word) => title.includes(word)) ||
				(!marked && issue.body && ` ${normalizedWords(issue.body).join(" ")} `.includes(phrase))
			) {
				return publicIssueUrl(issue.html_url);
			}
			if (marked && issue.state === "open") {
				open += 1;
			}
		}
		if (!response.headers.get("Link")?.includes('rel="next"')) {
			break;
		}
	}
	if (open >= openLimit) {
		throw new Error(`There are already ${openLimit} open capability issues.`);
	}

	const response = await fetch(issuesApi, {
		method: "POST",
		headers: { ...headers, "Content-Type": "application/json" },
		redirect: "manual",
		signal: AbortSignal.timeout(10_000),
		body: JSON.stringify({
			title: `Add capability to ${need}`,
			body: [
				marker,
				`## Problem\nThe agent cannot ${need}.`,
				`## Sanitized evidence\n${reason}`,
				`## Expected behavior\nThe agent can ${need} when the owner requests it.`,
				"## Suggested approach\nCheck whether an existing tool can support this operation and connect it through the agent's normal tool permissions.",
				`## Acceptance criteria\n- [ ] The agent can ${need} for an authorized owner request.\n- [ ] The operation follows the agent's permission rules.`,
			].join("\n\n"),
		}),
	});
	if (!response.ok) {
		throw new Error(`GitHub issue creation failed (${response.status}).`);
	}
	const issue = issueLink.safeParse(await response.json());
	if (!issue.success) {
		throw new Error("GitHub returned an invalid issue URL.");
	}
	return publicIssueUrl(issue.data.html_url);
}
