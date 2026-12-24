import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const web = "https://github.com/hyperlapse122/think-agent";
const api = "https://api.github.com/repos/hyperlapse122/think-agent";
const healthUrl = "https://think.h82.dev/healthz";
const root = new URL("../", import.meta.url);
const readFile = (path) => readFileSync(new URL(path, root), "utf8");
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const numericId = (value) => /^[1-9][0-9]*$/.test(value) && positiveInteger(Number(value));
const utc = (value) => {
	if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) {
		return Number.NaN;
	}
	const time = Date.parse(value);
	const canonical = value.length === 20 ? value.replace("Z", ".000Z") : value;
	return Number.isFinite(time) && new Date(time).toISOString() === canonical ? time : Number.NaN;
};
const hasKeys = (value, keys) =>
	value &&
	typeof value === "object" &&
	Object.keys(value).length === keys.length &&
	keys.every((key) => Object.hasOwn(value, key));

function table(markdown, heading, columns) {
	const start = markdown.split("\n").indexOf(heading);
	if (start === -1) {
		throw new Error("Parity matrix table heading is missing");
	}
	const rows = [];
	for (const line of markdown.split("\n").slice(start + 1)) {
		if (line.startsWith("## ")) {
			break;
		}
		if (!line.trimStart().startsWith("|")) {
			continue;
		}
		const cells = line
			.trim()
			.split("|")
			.slice(1, -1)
			.map((cell) => cell.trim());
		if (cells.length !== columns || cells.some((cell, index) => !cell && index < columns - 1)) {
			throw new Error("Parity matrix table has an invalid row");
		}
		rows.push(cells);
	}
	return rows;
}

export function checkMatrix(parity, runbook) {
	const [[header] = [], , ...matrix] = table(parity, "# Parity with Hermes Agent and OpenClaw", 4);
	const [[proceduresHeader] = [], , ...procedures] = table(runbook, "## Live procedures", 2);
	const capabilities = matrix.map(([name]) => name);
	if (
		header !== "Capability" ||
		proceduresHeader !== "Capability" ||
		capabilities.length === 0 ||
		new Set(capabilities).size !== capabilities.length ||
		capabilities.length !== procedures.length ||
		capabilities.some((name, index) => name !== procedures[index][0] || !procedures[index][1])
	) {
		throw new Error("Parity matrix and live procedures differ");
	}
	for (const [, , suites] of matrix) {
		if (
			suites.split(", ").some((suite) => {
				const name = /^`([a-z0-9-]+)`$/.exec(suite)?.[1];
				return !name || !existsSync(new URL(`apps/agent/test/${name}.test.ts`, root));
			})
		) {
			throw new Error("Parity matrix names an invalid offline suite");
		}
	}
	return capabilities;
}

function successfulJob(jobs, name, run) {
	const matches = jobs.filter((job) => job?.name === name);
	const job = matches[0];
	if (
		matches.length !== 1 ||
		job.status !== "completed" ||
		job.conclusion !== "success" ||
		job.run_id !== run.id ||
		job.run_attempt !== run.run_attempt ||
		job.head_sha !== run.head_sha ||
		!positiveInteger(job.id)
	) {
		throw new Error(`Deploy job did not pass for this release and attempt: ${name}`);
	}
	return job;
}

function successfulStep(job, name, runUrl, scope, earliest, latest) {
	const matches = Array.isArray(job.steps) ? job.steps.filter((step) => step?.name === name) : [];
	const step = matches[0];
	const completed = utc(step?.completed_at);
	if (
		matches.length !== 1 ||
		step.status !== "completed" ||
		step.conclusion !== "success" ||
		!positiveInteger(step.number) ||
		!(completed >= earliest && completed <= latest)
	) {
		throw new Error(`Deploy step did not pass: ${name}`);
	}
	return {
		scope,
		verdict: "pass",
		observedAt: step.completed_at,
		reference: `${runUrl}/job/${job.id}#step:${step.number}:1`,
	};
}

async function attestedRows({
	comments,
	capabilities,
	read,
	release,
	runId,
	attempt,
	deployed,
	now,
}) {
	const rows = new Map();
	for (const id of comments) {
		try {
			const comment = await read(`${api}/issues/comments/${id}`);
			const posted = utc(comment?.created_at);
			const body = comment?.body?.trim();
			const data = JSON.parse(/^```json\r?\n([\s\S]+)\r?\n```$/.exec(body)?.[1] ?? body);
			const observed = utc(data?.observedAt);
			if (
				String(comment.id) !== id ||
				comment.issue_url !== `${api}/issues/87` ||
				comment.author_association !== "OWNER" ||
				comment.updated_at !== comment.created_at ||
				!hasKeys(data, ["release", "run", "attempt", "observedAt", "results"]) ||
				data.release !== release ||
				data.run !== runId ||
				data.attempt !== attempt ||
				!(observed >= deployed && observed <= posted && posted <= now) ||
				!Array.isArray(data.results) ||
				data.results.length === 0 ||
				data.results.length > capabilities.length
			) {
				throw new Error();
			}
			for (const row of data.results) {
				if (
					!hasKeys(row, ["capability", "verdict"]) ||
					!capabilities.includes(row.capability) ||
					rows.has(row.capability) ||
					!["pass", "fail"].includes(row.verdict)
				) {
					throw new Error();
				}
				rows.set(row.capability, {
					capability: row.capability,
					verdict: row.verdict,
					scope: "owner-attested-live",
					observedAt: data.observedAt,
					reference: `${web}/issues/87#issuecomment-${id}`,
				});
			}
		} catch {
			throw new Error(`Invalid or unavailable live attestation: issue comment ${id}`);
		}
	}
	return capabilities.map(
		(capability) =>
			rows.get(capability) ?? {
				capability,
				verdict: "blocked",
				reason: "live-evidence-missing",
			},
	);
}

async function latestDeploy(read, release, runId, latest) {
	const runs = new Map();
	let total;
	for (let page = 1; total === undefined || runs.size < total; page++) {
		const history = await read(
			`${api}/actions/workflows/deploy.yml/runs?branch=main&per_page=100&page=${page}`,
		);
		total ??= history?.total_count;
		if (
			!positiveInteger(total) ||
			total > 1000 ||
			history?.total_count !== total ||
			!Array.isArray(history.workflow_runs) ||
			history.workflow_runs.length !== Math.min(100, total - runs.size)
		) {
			throw new Error("Deploy history is incomplete or changed during collection");
		}
		for (const run of history.workflow_runs) {
			if (!positiveInteger(run?.id) || runs.has(run.id) || !Number.isFinite(utc(run.updated_at))) {
				throw new Error("Deploy history contains invalid or duplicate runs");
			}
			if (run.status !== "completed") {
				throw new Error("A main Deploy run is still active");
			}
			runs.set(run.id, run);
		}
	}
	// GitHub lists runs by creation. A rerun changes the update time of an older run.
	const [run, previous] = [...runs.values()].sort(
		(left, right) => utc(right.updated_at) - utc(left.updated_at),
	);
	const started = utc(run?.run_started_at);
	if (
		String(run?.id) !== runId ||
		run.head_sha !== release ||
		run.head_branch !== "main" ||
		run.path !== ".github/workflows/deploy.yml" ||
		!["push", "workflow_dispatch"].includes(run.event) ||
		run.status !== "completed" ||
		run.conclusion !== "success" ||
		!positiveInteger(run.run_attempt) ||
		!(started <= utc(run.updated_at) && utc(run.updated_at) <= latest) ||
		run.updated_at === previous?.updated_at
	) {
		throw new Error("The latest main Deploy did not succeed for the requested release and run");
	}
	return run;
}

export async function collectAcceptance({ release, runId, capabilities, comments, read, now }) {
	if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(release) || ![runId, ...comments].every(numericId)) {
		throw new Error("Use a full release SHA and numeric Deploy run and comment IDs");
	}
	const latest = utc(now);
	const run = await latestDeploy(read, release, runId, latest);
	const started = utc(run.run_started_at);
	const attempt = run.run_attempt;
	const runUrl = `${web}/actions/runs/${runId}`;
	const attemptUrl = `${runUrl}/attempts/${attempt}`;
	const jobList = await read(`${api}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`);
	if (!Array.isArray(jobList?.jobs) || jobList.total_count !== jobList.jobs.length) {
		throw new Error("Deploy attempt has missing job evidence");
	}
	const jobs = jobList.jobs;
	const ci = successfulJob(jobs, "ci / Format, lint, test, build, validate", run);
	const releaseJob = successfulJob(jobs, "release", run);
	const production = successfulJob(jobs, "production", run);
	const modelBehavior = successfulStep(
		releaseJob,
		"Check real model behavior",
		runUrl,
		"live-model-synthetic-integrations",
		started,
		latest,
	);
	const publish = successfulStep(
		releaseJob,
		"Publish the release",
		runUrl,
		"release-publication",
		utc(modelBehavior.observedAt),
		latest,
	);
	const productionSmoke = successfulStep(
		production,
		"Deploy",
		runUrl,
		"live-production-smoke",
		utc(publish.observedAt),
		latest,
	);
	const rows = await attestedRows({
		comments,
		capabilities,
		read,
		release,
		runId,
		attempt,
		deployed: utc(productionSmoke.observedAt),
		now: latest,
	});
	const health = await read(healthUrl);
	if (!hasKeys(health, ["release"]) || health.release !== release) {
		throw new Error("Production health does not confirm the requested release");
	}
	const confirmed = await latestDeploy(read, release, runId, latest);
	if (confirmed.run_attempt !== attempt || confirmed.updated_at !== run.updated_at) {
		throw new Error("Deploy attempt changed during evidence collection");
	}
	const verdict = rows.some((row) => row.verdict === "fail")
		? "fail"
		: rows.some((row) => row.verdict === "blocked")
			? "blocked"
			: "pass";
	return {
		release,
		observedAt: now,
		deploy: attemptUrl,
		verdict,
		gates: {
			ci: { verdict: "pass", reference: `${runUrl}/job/${ci.id}` },
			modelBehavior,
			publish,
			productionSmoke,
			health: { scope: "live-production", verdict: "pass", reference: healthUrl },
		},
		rows,
	};
}

export function checkReleaseContract(release, cwd = root) {
	try {
		execFileSync(
			"git",
			[
				"diff",
				"--quiet",
				"--exit-code",
				release,
				"--",
				".github/workflows/deploy.yml",
				".github/workflows/ci.yml",
				"docs/parity.md",
				"apps/agent/test",
				"apps/agent/package.json",
				"apps/agent/cloudflare.config.ts",
				"apps/agent/vite.config.ts",
				"vite.config.ts",
				"pnpm-lock.yaml",
				"infra/deploy.sh",
				"infra/scripts/smoke.sh",
				"infra/scripts/release.sh",
				"infra/scripts/tool-choice.sh",
				"infra/scripts/tool-choice-release.jq",
				"infra/scripts/tool-choice.jq",
			],
			{ cwd, stdio: "ignore" },
		);
	} catch {
		throw new Error(
			"Deploy evidence producers or parity matrix differ from this checkout, or the release commit is unavailable",
		);
	}
}

async function readRemote(url) {
	const github = url.startsWith(api + "/");
	const headers = { accept: github ? "application/vnd.github+json" : "application/json" };
	if (github && process.env.GH_TOKEN) {
		headers.authorization = `Bearer ${process.env.GH_TOKEN}`;
	}
	try {
		const result = await fetch(url, {
			headers,
			cache: "no-store",
			redirect: "error",
			signal: AbortSignal.timeout(10_000),
		});
		if (result.ok) {
			return await result.json();
		}
	} catch {
		// The evidence check reports which input was unavailable.
	}
}

async function main() {
	const capabilities = checkMatrix(
		readFile("docs/parity.md"),
		readFile("docs/parity-acceptance.md"),
	);
	const [release, runId, ...comments] = process.argv.slice(2);
	if (release === "--check-matrix" && !runId) {
		process.stdout.write(`Parity matrix and live procedures match (${capabilities.length} rows)\n`);
		return;
	}
	if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(release ?? "") || !runId) {
		throw new Error(
			"Usage: node scripts/parity-acceptance.mjs <release-sha> <deploy-run-id> [comment-id ...]",
		);
	}
	checkReleaseContract(release);
	const report = await collectAcceptance({
		release,
		runId,
		capabilities,
		comments,
		read: readRemote,
		now: new Date().toISOString(),
	});
	process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
	process.exitCode = { pass: 0, fail: 1, blocked: 2 }[report.verdict];
}

if (import.meta.main) {
	try {
		await main();
	} catch (error) {
		process.stderr.write(`${error.message}\n`);
		process.exitCode = 1;
	}
}
