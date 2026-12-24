import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkMatrix, checkReleaseContract, collectAcceptance } from "./parity-acceptance.mjs";

const parity = readFileSync(new URL("../docs/parity.md", import.meta.url), "utf8");
const runbook = readFileSync(new URL("../docs/parity-acceptance.md", import.meta.url), "utf8");
const sha = "a".repeat(64);
const now = "2026-12-24T12:00:00Z";
const deployed = "2026-12-24T11:00:00Z";
const repo = "https://api.github.com/repos/hyperlapse122/think-agent";
const runUrl = repo + "/actions/workflows/deploy.yml/runs?branch=main&per_page=100&page=1";
const jobsUrl = repo + "/actions/runs/42/attempts/2/jobs?per_page=100";
const commentUrl = repo + "/issues/comments/17";
const healthUrl = "https://think.h82.dev/healthz";
const capability = "Private chat, queue and stop";

await test("every tested capability has exactly one ordered runbook row and existing offline suites", () => {
	const rows = checkMatrix(parity, runbook);
	assert.equal(rows[0], capability);
	assert.equal(rows.at(-1), "Second client");
	for (const drift of [
		parity.replace("Second client", "Alternate client"),
		parity.replace(
			"| Second client",
			"| Another capability | Tested | `client` | |\n| Second client",
		),
		parity.replace("`client`", "`missing-suite`"),
	]) {
		assert.throws(() => checkMatrix(drift, runbook), /matrix/i);
	}
	assert.throws(
		() => checkMatrix(parity, runbook.replace(/\n\| Second client[^\n]+/, "")),
		/matrix/i,
	);
});

function step(name, number, completed_at) {
	return { name, number, status: "completed", conclusion: "success", completed_at };
}

function fixture() {
	const jobs = [
		{ id: 100, name: "ci / Format, lint, test, build, validate", conclusion: "success" },
		{
			id: 101,
			name: "release",
			conclusion: "success",
			steps: [
				step("Check real model behavior", 5, "2026-12-24T10:30:00Z"),
				step("Publish the release", 6, "2026-12-24T10:31:00Z"),
			],
		},
		{
			id: 102,
			name: "production",
			conclusion: "success",
			steps: [step("Deploy", 5, deployed)],
		},
	].map((job) => ({
		...job,
		run_id: 42,
		run_attempt: 2,
		head_sha: sha,
		status: "completed",
	}));
	const observation = {
		release: sha,
		run: "42",
		attempt: 2,
		observedAt: "2026-12-24T11:30:00Z",
		results: [{ capability, verdict: "pass" }],
	};
	const comment = {
		id: 17,
		issue_url: repo + "/issues/87",
		author_association: "OWNER",
		created_at: "2026-12-24T11:35:00Z",
		updated_at: "2026-12-24T11:35:00Z",
		body: JSON.stringify(observation),
	};
	const run = {
		id: 42,
		run_attempt: 2,
		head_sha: sha,
		head_branch: "main",
		path: ".github/workflows/deploy.yml",
		status: "completed",
		conclusion: "success",
		event: "push",
		run_started_at: "2026-12-24T10:00:00Z",
		updated_at: "2026-12-24T11:00:05Z",
	};
	const responses = new Map([
		[runUrl, { total_count: 1, workflow_runs: [run] }],
		[jobsUrl, { total_count: jobs.length, jobs }],
		[healthUrl, { release: sha }],
		[commentUrl, comment],
	]);
	const requested = [];
	const read = async (url) => {
		requested.push(url);
		return structuredClone(responses.get(url));
	};
	const collect = (comments = []) =>
		collectAcceptance({
			release: sha,
			runId: "42",
			capabilities: checkMatrix(parity, runbook),
			comments,
			read,
			now,
		});
	return { collect, requested, responses, comment, observation, run, jobs };
}

await test("successful Deploy and current health certify release gates while live rows remain blocked", async () => {
	const { collect, requested } = fixture();
	const report = await collect();
	assert.deepEqual(requested, [runUrl, jobsUrl, healthUrl, runUrl]);
	assert.equal(report.release, sha);
	assert.equal(report.gates.modelBehavior.scope, "live-model-synthetic-integrations");
	assert.equal(report.gates.productionSmoke.scope, "live-production-smoke");
	assert.equal(
		report.gates.modelBehavior.reference,
		"https://github.com/hyperlapse122/think-agent/actions/runs/42/job/101#step:5:1",
	);
	assert.ok(report.rows.every(({ verdict }) => verdict === "blocked"));
	assert.equal(report.verdict, "blocked");
});

await test("reject stale, failed, missing or mismatched production and gate evidence", async () => {
	for (const change of [
		({ run }) => (run.id = 41),
		({ run }) => (run.head_sha = "b".repeat(64)),
		({ run }) => (run.head_branch = "feature"),
		({ run }) => (run.event = "pull_request"),
		({ run }) => (run.conclusion = "failure"),
		({ responses }) => responses.delete(runUrl),
		({ jobs }) => jobs.pop(),
		({ jobs }) => (jobs[0].conclusion = "skipped"),
		({ jobs }) => (jobs[1].head_sha = "c".repeat(64)),
		({ jobs }) => (jobs[2].run_attempt = 1),
		({ jobs }) => (jobs[1].steps[0].conclusion = "skipped"),
		({ jobs }) => (jobs[2].steps[0].completed_at = "2026-12-24T09:00:00Z"),
		({ responses }) => responses.set(healthUrl, { release: "c".repeat(64) }),
		({ responses }) => responses.delete(healthUrl),
	]) {
		const context = fixture();
		change(context);
		await assert.rejects(context.collect(), /Deploy|health/);
	}
});

await test("only release-bound owner attestations decide live row outcomes", async () => {
	const { collect, comment, observation } = fixture();
	const report = await collect(["17"]);
	assert.deepEqual(report.rows[0], {
		capability,
		verdict: "pass",
		scope: "owner-attested-live",
		observedAt: "2026-12-24T11:30:00Z",
		reference: "https://github.com/hyperlapse122/think-agent/issues/87#issuecomment-17",
	});
	observation.results[0].verdict = "fail";
	comment.body = JSON.stringify(observation);
	assert.equal((await collect(["17"])).verdict, "fail");
	observation.results = checkMatrix(parity, runbook).map((name) => ({
		capability: name,
		verdict: "pass",
	}));
	comment.body = `\`\`\`json\n${JSON.stringify(observation)}\n\`\`\``;
	assert.equal((await collect(["17"])).verdict, "pass");
});

await test("reject stale, mismatched, duplicate, missing and unsanitized attestations", async () => {
	for (const change of [
		({ observation }) => (observation.attempt = 1),
		({ observation }) => (observation.run = "41"),
		({ observation }) => (observation.release = "b".repeat(64)),
		({ observation }) => (observation.observedAt = "2026-12-24T10:59:59Z"),
		({ observation }) => (observation.observedAt = "2026-12-25T00:00:00Z"),
		({ observation }) => (observation.results[0].note = "SENSITIVE-FIXTURE"),
		({ observation }) => observation.results.push(observation.results[0]),
		({ observation }) => (observation.results[0].capability = "unknown"),
		({ comment }) => (comment.author_association = "NONE"),
		({ comment }) => (comment.issue_url = repo + "/issues/172"),
		({ responses }) => responses.delete(commentUrl),
	]) {
		const context = fixture();
		change(context);
		context.comment.body = JSON.stringify(context.observation);
		await assert.rejects(context.collect(["17"]), (error) => {
			assert.match(error.message, /attestation/);
			assert.doesNotMatch(error.message, /SENSITIVE-FIXTURE/);
			return true;
		});
	}
});

await test("a newer Deploy or a newer rerun blocks old success even if health returns the same SHA", async () => {
	for (const [id, status, conclusion] of [
		[43, "in_progress", null],
		[41, "completed", "failure"],
	]) {
		const { collect, responses, run } = fixture();
		const newer = { ...run, id, status, conclusion, updated_at: "2026-12-24T11:40:00Z" };
		responses.set(runUrl, {
			total_count: 2,
			workflow_runs: id > run.id ? [newer, run] : [run, newer],
		});
		await assert.rejects(collect(), /Deploy/);
	}
});

await test("a new attempt while checking health invalidates the collected report", async () => {
	const { collect, responses, run } = fixture();
	responses.set(healthUrl, {
		get release() {
			run.run_attempt = 3;
			return sha;
		},
	});
	await assert.rejects(collect(), /Deploy/);
});

await test("a release report requires its evidence producers and parity matrix", () => {
	const directory = mkdtempSync(join(tmpdir(), "parity-contract-"));
	const paths = [
		".github/workflows/ci.yml",
		"infra/scripts/release.sh",
		"apps/agent/test/release-delegation.test.ts",
		"docs/parity.md",
	];
	const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
	try {
		git("init", "--quiet");
		for (const path of paths) {
			const file = join(directory, path);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, "release evidence\n");
		}
		git("add", ...paths);
		const tree = git("write-tree");
		assert.doesNotThrow(() => checkReleaseContract(tree, directory));
		for (const path of paths) {
			const file = join(directory, path);
			writeFileSync(file, "different evidence\n");
			assert.throws(
				() => checkReleaseContract(tree, directory),
				/evidence producers or parity matrix differ/,
			);
			writeFileSync(file, "release evidence\n");
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
