import { afterEach, expect, it, vi } from "vitest";
import type { CapabilityGap } from "../src/capability-gap.ts";
import { fileCapabilityIssue } from "../src/capability-issues.ts";

const api = "https://api.github.com/repos/hyperlapse122/think-agent/issues";
const issueUrl = "https://github.com/hyperlapse122/think-agent/issues/101";
const gap = { action: "send", object: "email", reason: "no integration" } satisfies CapabilityGap;
const next = { Link: '<https://api.github.com/repositories/123/issues?page=2>; rel="next"' };

function mockGitHub(...responses: Array<Response>) {
	const mock = vi.fn<typeof fetch>();
	for (const response of responses) {
		mock.mockResolvedValueOnce(response);
	}
	vi.stubGlobal("fetch", mock);
	return mock;
}

afterEach(() => vi.unstubAllGlobals());

it("files a missing capability in the fixed repository using a structured public issue", async () => {
	const github = mockGitHub(
		Response.json([]),
		Response.json({ html_url: issueUrl }, { status: 201 }),
	);
	await expect(fileCapabilityIssue("secret-token", gap)).resolves.toBe(issueUrl);
	expect(github).toHaveBeenCalledTimes(2);
	expect(github.mock.calls[0]?.[0]).toBe(`${api}?state=all&per_page=100&page=1`);
	const [url, request] = github.mock.calls[1] ?? [];
	expect(url).toBe(api);
	expect(request?.method).toBe("POST");
	expect(new Headers(request?.headers).get("Authorization")).toBe("Bearer secret-token");
	expect(request?.body).toEqual(expect.any(String));
	const payload = JSON.parse(String(request?.body));
	expect(payload).toEqual({ title: "Add capability to send email", body: expect.any(String) });
	for (const section of [
		"## Problem",
		"## Sanitized evidence\nno integration",
		"## Expected behavior",
		"## Suggested approach",
		"## Acceptance criteria",
	]) {
		expect(payload.body).toContain(section);
	}
	expect(payload.body).not.toContain("secret-token");
});

it.each([
	{ title: "Let the agent send emails", body: null },
	{ title: "Add mail integration", body: "The agent should send emails on request." },
	{ title: "Renamed email capability", body: "<!-- think-agent-capability: send | email -->" },
])("reuses closed issues on later pages ($title)", async (match) => {
	const github = mockGitHub(
		Response.json([], { headers: next }),
		Response.json([{ ...match, html_url: issueUrl, state: "closed" }]),
	);
	await expect(fileCapabilityIssue("token", gap)).resolves.toBe(issueUrl);
	expect(github).toHaveBeenCalledTimes(2);
	expect(github.mock.calls[1]?.[0]).toBe(`${api}?state=all&per_page=100&page=2`);
});

it("counts only open marked issues toward the cap and ignores pull requests", async () => {
	const marked = {
		html_url: issueUrl,
		title: "Add calendar capabilities",
		body: "<!-- think-agent-capability: create | calendar event -->",
		state: "open",
	};
	const firstPage = [
		...Array.from({ length: 4 }, (_, index) => ({ ...marked, html_url: `${issueUrl}${index}` })),
		{ ...marked, html_url: `${issueUrl}4`, state: "closed" },
		{ ...marked, html_url: `${issueUrl}5`, body: null },
		{
			...marked,
			html_url: "https://github.com/hyperlapse122/think-agent/pull/102",
			title: "Let the agent send email",
			pull_request: {},
		},
	];
	const belowCap = mockGitHub(Response.json(firstPage), Response.json({ html_url: issueUrl }));
	await expect(fileCapabilityIssue("token", gap)).resolves.toBe(issueUrl);
	expect(belowCap.mock.calls[1]?.[1]?.method).toBe("POST");

	const github = mockGitHub(Response.json(firstPage, { headers: next }), Response.json([marked]));
	await expect(fileCapabilityIssue("token", gap)).rejects.toThrow("5 open capability issues");
	expect(github).toHaveBeenCalledTimes(2);
	expect(github.mock.calls[1]?.[0]).toBe(`${api}?state=all&per_page=100&page=2`);
});

it("rejects personal data in an untyped gap before contacting GitHub", async () => {
	const github = mockGitHub();
	for (const input of [
		{ ...gap, reason: "Send details to private@example.test" },
		{ ...gap, object: "private@example.test" },
		{ ...gap, action: "send account 123456" },
		{ ...gap, transcript: "Send details to private@example.test" },
	]) {
		const result = fileCapabilityIssue("token", input);
		await expect(result).rejects.toThrow("Invalid capability gap");
	}
	expect(github).not.toHaveBeenCalled();
});

it("leaves the repository alone when the duplicate lookup fails", async () => {
	const github = mockGitHub(new Response("private@example.test", { status: 403 }));
	await expect(fileCapabilityIssue("token", gap)).rejects.toThrow(
		"GitHub issue lookup failed (403)",
	);
	expect(github).toHaveBeenCalledTimes(1);
});
