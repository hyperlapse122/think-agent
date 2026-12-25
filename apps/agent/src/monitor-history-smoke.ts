import { Monitors } from "./monitors.ts";
import { UrlGrants } from "./web.ts";

export const MONITOR_HISTORY_MEDIA = "application/vnd.think-agent.monitor-history-smoke+json";

const alpha = "a1000001";
const beta = "b2000002";
const conversation = "synthetic-monitor-alpha";
const url = "https://fixture.invalid/monitor-history";
const instruction = "Synthetic monitor instruction";
const baseline = "Synthetic private baseline";
const change = "Synthetic private update";
const unreadable = new Error("Synthetic private read failure");
const interrupted = new Error("Synthetic private submission interruption");

function check(condition: unknown): asserts condition {
	if (!condition) {
		throw new Error("Monitor history smoke assertion failed");
	}
}

function expectHistory(monitors: Monitors, id: string, ...expected: Array<string>) {
	const [heading, ...rows] = monitors.historyCommand(`/monitors ${id}`).split("\n");
	check(heading === `Monitor ${id} · checks (UTC)` && rows.length === expected.length);
	for (const [index, row] of rows.entries()) {
		const [time, ...label] = row.split(" · ");
		check(time && new Date(time).toISOString() === time);
		check(label.join(" · ") === expected[index]);
	}
}

async function fire(monitors: Monitors, id: string, occurrence: string) {
	const taskId = `monitor-${id}`;
	const task = monitors.schedules()[taskId];
	check(task?.handler && task.schedule === "every 5 minutes");
	const at = Date.now();
	await task.handler({
		taskId,
		schedule: task.schedule,
		scheduleKind: "interval",
		scheduledFor: at,
		scheduledForDate: new Date(at),
		occurrenceKey: occurrence,
		idempotencyKey: occurrence,
	});
}

export function clearMonitorHistoryFixture({ sql }: DurableObjectStorage) {
	sql.exec("DROP TABLE IF EXISTS monitor_history; DROP TABLE IF EXISTS monitors");
}

export async function exerciseMonitorHistory(storage: DurableObjectStorage) {
	const { sql } = storage;
	const grants = new UrlGrants(sql);
	let content = baseline;
	let readFailed = false;
	let attempts = 0;
	const submitted = new Map<string, string>();
	const open = () => {
		const monitors = new Monitors(storage, {
			grants,
			read: async (target) => {
				check(target === url);
				if (readFailed) {
					throw unreadable;
				}
				return content;
			},
			run: async (target, id, prompt) => {
				attempts++;
				check(target === conversation && id === `monitor:${alpha}:2`);
				check([url, instruction, baseline, change].every((marker) => prompt.includes(marker)));
				if (!submitted.has(id)) {
					submitted.set(id, prompt);
					throw interrupted;
				}
				check(submitted.get(id) === prompt);
			},
			alert: async () => {
				throw new Error("Unexpected monitor smoke alert");
			},
			reschedule: async () => {},
		});
		monitors.setUp();
		return monitors;
	};

	let monitors = open();
	for (const [id, name] of [
		[alpha, conversation],
		[beta, "synthetic-monitor-beta"],
	]) {
		sql.exec(
			`INSERT INTO monitors (id, conversation, url, instruction, minutes, history_generation)
			 VALUES (?, ?, ?, ?, 5, ?)`,
			id,
			name,
			url,
			instruction,
			id,
		);
	}

	const baselineSaved = "Baseline saved";
	const unchanged = "Page unchanged";
	const failure = "Page read failed";
	const unconfirmed = "Page changed · turn submission unconfirmed";
	const confirmed = "Page changed · turn submitted";
	await fire(monitors, alpha, "baseline");
	await fire(monitors, beta, "baseline");
	expectHistory(monitors, alpha, baselineSaved);
	expectHistory(monitors, beta, baselineSaved);
	await fire(monitors, alpha, "unchanged");
	expectHistory(monitors, alpha, unchanged, baselineSaved);

	readFailed = true;
	await fire(monitors, alpha, "read-failed");
	expectHistory(monitors, alpha, failure, unchanged, baselineSaved);
	check([...submitted].length === 0);
	readFailed = false;
	content = change;
	try {
		await fire(monitors, alpha, "change");
		throw new Error("Monitor smoke submission should be unconfirmed");
	} catch (error) {
		check(error === interrupted);
	}

	monitors = open();
	expectHistory(monitors, alpha, unconfirmed, failure, unchanged, baselineSaved);
	await fire(monitors, alpha, "change");
	expectHistory(monitors, alpha, confirmed, failure, unchanged, baselineSaved);
	await fire(monitors, alpha, "change");
	expectHistory(monitors, alpha, confirmed, failure, unchanged, baselineSaved);
	check(attempts === 2 && submitted.size === 1);
	expectHistory(monitors, beta, baselineSaved);

	const result = await monitors
		.tool(conversation, () => "owner")
		.execute(
			{ request: { operation: "delete", id: alpha } },
			{ toolCallId: "monitor-history-delete", messages: [], context: {} },
		);
	check(result && "done" in result && result.done === "delete");
	check(!monitors.schedules()[`monitor-${alpha}`]);
	check(
		monitors.historyCommand(`/monitors ${alpha}`) === "Use /monitors ID with an ID from /monitors.",
	);
	check(!sql.exec("SELECT 1 FROM monitor_history WHERE monitor_id = ?", alpha).toArray().length);
	expectHistory(monitors, beta, baselineSaved);

	return true;
}
