import { expect, it, vi } from "vitest";
import { fileCapabilityIssue } from "../src/capability-issues.ts";

const repo = { owner: "hyperlapse122", repo: "think-agent" };
const issueUrl = "https://github.com/hyperlapse122/think-agent/issues/101";
const gap = { action: "send", object: "email", reason: "no integration" };
function page(issues: Array<unknown>, endCursor?: string) {
	return JSON.stringify({ issues, pageInfo: { hasNextPage: Boolean(endCursor), endCursor } });
}

it("creates a public report through the connected GitHub tools", async () => {
	const github = vi
		.fn()
		.mockResolvedValueOnce(page([]))
		.mockResolvedValueOnce(JSON.stringify({ url: issueUrl }));
	await expect(fileCapabilityIssue(github, gap)).resolves.toBe(issueUrl);
	expect(github).toHaveBeenNthCalledWith(1, "list_issues", { ...repo, perPage: 10 });
	expect(github).toHaveBeenNthCalledWith(2, "issue_write", {
		...repo,
		method: "create",
		title: "Add capability to send email",
		body: expect.stringContaining("## Sanitized evidence\nno integration"),
	});
});

it.each([
	{ title: "Let the agent send emails" },
	{ title: "Add mail integration", body: "The agent should send emails on request." },
	{ title: "Renamed", body: "Agent capability: send email\n\n## Problem" },
])("reuses closed issues on later pages ($title)", async (match) => {
	const github = vi
		.fn()
		.mockResolvedValueOnce(page([], "next"))
		.mockResolvedValueOnce(page([{ ...match, number: 101, state: "CLOSED" }]));
	await expect(fileCapabilityIssue(github, gap)).resolves.toBe(issueUrl);
	expect(github).toHaveBeenCalledTimes(2);
	expect(github).toHaveBeenLastCalledWith("list_issues", { ...repo, perPage: 10, after: "next" });
});

it("counts only open reports across pages", async () => {
	const issue = {
		number: 1,
		title: "Calendar",
		body: "Agent capability: sync calendar events",
		state: "OPEN",
	};
	const first = page(
		[1, 2, 3, 4].map((number) => ({ ...issue, number })),
		"next",
	);
	const github = vi
		.fn()
		.mockResolvedValueOnce(first)
		.mockResolvedValueOnce(page([{ ...issue, number: 5 }]));
	await expect(fileCapabilityIssue(github, gap)).rejects.toThrow("5 open");
	expect(github).toHaveBeenCalledTimes(2);
	const below = vi
		.fn()
		.mockResolvedValueOnce(first)
		.mockResolvedValueOnce(
			page([
				{ ...issue, state: "closed" },
				{ ...issue, body: null },
			]),
		)
		.mockResolvedValueOnce(JSON.stringify({ url: issueUrl }));
	await expect(fileCapabilityIssue(below, gap)).resolves.toBe(issueUrl);
});

it("does not write after an incomplete MCP result", async () => {
	const github = vi.fn().mockResolvedValue('{"issues":[');
	await expect(fileCapabilityIssue(github, gap)).rejects.toThrow();
	expect(github).toHaveBeenCalledTimes(1);
});

it("rejects personal data in an untyped gap before contacting GitHub", async () => {
	const github = vi.fn();
	for (const input of [
		{ ...gap, reason: "Send details to private@example.test" },
		{ ...gap, object: "private@example.test" },
		{ ...gap, action: "send account 123456" },
		{ ...gap, transcript: "Send details to private@example.test" },
	]) {
		const result = fileCapabilityIssue(github, input);
		await expect(result).rejects.toThrow("Invalid capability gap");
	}
	expect(github).not.toHaveBeenCalled();
});
