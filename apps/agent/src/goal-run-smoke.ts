import { routeModel } from "@h82/models";
import type { Approvals } from "./approvals.ts";
import type { Conversations } from "./conversations.ts";
import { containsCredential } from "./credential-filter.ts";
import { Deliveries } from "./deliveries.ts";
import { GoalRuns } from "./goal-runs.ts";
import type { GoalWake } from "./goal-runs.ts";
import { goalConversations } from "./goal-smoke.ts";
import { OwnerGoals, goalScope } from "./owner-goals.ts";
import { Runs, meterCalls } from "./runs.ts";

const name = "goal-execution";
const objective = "Check two synthetic rows";
const criteria = "Both rows checked";
const first = "Checked row one.";
const last = "Checked row two.";
const evidence = "Both synthetic rows were checked.";
const cap = 10_000;
const limits = { run: cap, day: cap };
type Model = Parameters<typeof routeModel>[0];

function check(value: unknown): asserts value {
	if (!value) {
		throw new Error("Goal execution smoke assertion failed");
	}
}

function unexpected(): never {
	throw new Error("Unexpected goal smoke operation");
}

export async function exerciseGoalRuns(
	storage: DurableObjectStorage,
	env: Env,
	approvals: Approvals,
) {
	const notifications: Array<string> = [];
	const sentCount = () => notifications.length;
	const deliveries = new Deliveries(
		storage,
		{ ...env, TELEGRAM_OWNER_ID: "61001", TELEGRAM_BOT_TOKEN: "goal-smoke" },
		async (id): Promise<object> => {
			await deliveries.deliver(
				{ id },
				{ do: async (_name, work) => work(), sleep: unexpected, sleepUntil: unexpected },
			);
			return {};
		},
		async (_env, text, options) => {
			check(options?.kind === "goal");
			notifications.push(text);
			return "sent";
		},
	);

	let response: Model["doGenerate"] = unexpected;
	let calls = 0;
	const dispatchCount = () => calls;
	const model: Model = {
		specificationVersion: "v4",
		provider: "synthetic",
		modelId: "goal-smoke",
		supportedUrls: {},
		doGenerate: (request) => {
			calls++;
			return response(request);
		},
		doStream: unexpected,
	};

	const runs = new Runs(storage, limits, {}, "UTC");
	const schedules = new Map<string, GoalWake>();
	const owner = new OwnerGoals(storage, containsCredential, {
		started: (scope) => executor.started(scope),
		start: (payload) => executor.start(payload),
		cancel: (scope) => executor.cancel(scope),
		retire: (scope) => executor.retire(scope),
	});
	const conversations: Conversations = goalConversations(storage, approvals, owner);
	const openExecutor = (runStore: Runs) =>
		new GoalRuns(storage, owner.ledger, runStore, deliveries, {
			model: (meter) => routeModel(model, { meter: meterCalls(meter, "goal") }),
			current: (name, epoch) => conversations.has(name) && approvals.mcpEpoch(name) === epoch,
			schedule: async (payload) => {
				const id = payload.id;
				schedules.set(id, payload);
				return { id, time: 1 };
			},
			cancelSchedule: async (id) => schedules.delete(id),
			containsCredential,
		});
	const executor = openExecutor(runs);
	conversations.setUp();
	owner.ledger.setUp();
	executor.setUp();
	deliveries.setUp();
	runs.setUp();
	await conversations.ownerCommand(`/new ${name}`);
	const currentEpoch = approvals.mcpEpoch(name);
	check(currentEpoch !== undefined);
	const epoch: string = currentEpoch;
	const conversation = goalScope(name, epoch);
	const now = Date.now();
	let messageId = 200;
	const send = (command: string) => {
		const id = messageId++;
		return owner.handle(
			command,
			{
				owner: true,
				direct: true,
				messageId: id,
				updateId: id,
				now,
				sentAt: Math.floor(now / 1000),
			},
			() => {
				const current = approvals.mcpEpoch(name);
				return current === undefined ? undefined : { name, epoch: current };
			},
		);
	};

	async function create(tokens = cap) {
		const id = `g-${messageId}`;
		check(
			(await send(`/goal create 3 ${tokens} | ${objective} | ${criteria}`)).startsWith(
				`Saved ${id}.`,
			),
		);
		const scope = { conversation, id };
		const payload = { name, epoch, id };
		return {
			id,
			state: () => owner.ledger.get(scope),
			started: () => executor.started(scope),
			queued: () => schedules.has(id),
			wake: (time: number, runner = executor) =>
				runner.wake(schedules.get(id) ?? payload, { id, time }),
			run: (time: number) => runs.get(`goal:${conversation}:${id}:${time}`),
		};
	}

	async function start(goal: Awaited<ReturnType<typeof create>>) {
		check((await send(`/goal start ${goal.id} confirm`)).startsWith(`Started ${goal.id}.`));
		check(goal.started() && goal.queued());
	}

	function answer(
		progress: string | null,
		complete: boolean,
		during?: (signal: AbortSignal) => Promise<void>,
	) {
		response = async ({ prompt, tools, maxOutputTokens, abortSignal }) => {
			const user = prompt.find(({ role }) => role === "user");
			check(user?.role === "user");
			const [part, extra] = user.content;
			check(
				!extra &&
					part?.type === "text" &&
					part.text === JSON.stringify({ objective, criteria, progress }) &&
					!tools?.length &&
					maxOutputTokens === 384 &&
					abortSignal &&
					!abortSignal.aborted,
			);
			await during?.(abortSignal);
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							complete
								? { status: "complete", progress: last, evidence }
								: { status: "continue", progress: first },
						),
					},
				],
				finishReason: { unified: "stop", raw: undefined },
				usage: {
					inputTokens: { total: 12, noCache: 12, cacheRead: undefined, cacheWrite: undefined },
					outputTokens: { total: 8, text: 8, reasoning: undefined },
				},
				warnings: [],
			};
		};
	}

	function terminal(id: string, reason: string, runs: number, tokens: number, limit = cap) {
		const key = `goal:${conversation}:${id}`;
		const row = storage.sql
			.exec<{ state: string }>("SELECT state FROM deliveries WHERE key = ? AND kind = 'goal'", key)
			.toArray()[0];
		const prefix = `Goal ${id} in ${name} · `;
		const messages = notifications.filter((text) => text.startsWith(prefix));
		check(
			row?.state === "sent" &&
				messages.length === 1 &&
				messages[0] === `${prefix}${reason}\nRuns ${runs} / 3\nTokens ${tokens} / ${limit}`,
		);
	}

	const completed = await create();
	check(
		(await send(`/goal start ${completed.id}`)).includes(`/goal start ${completed.id} confirm`),
	);
	check(!completed.started() && !completed.queued());
	await completed.wake(1);
	check(dispatchCount() === 0 && completed.state()?.runs === 0);
	await start(completed);
	answer(null, false, async () => {
		await completed.wake(1);
		await completed.wake(2);
	});
	await completed.wake(1);
	await completed.wake(1);
	const partial = completed.state();
	check(
		partial?.progress === first &&
			partial.runs === 1 &&
			partial.tokens === 20 &&
			partial.reason === null &&
			sentCount() === 0,
	);
	answer(first, true);
	await completed.wake(2);
	await completed.wake(2);
	await completed.wake(3);
	const done = completed.state();
	check(
		done?.reason === "criteria_met" &&
			done.progress === `${last}\n\nEvidence\n${evidence}` &&
			done.runs === 2 &&
			done.tokens === 40 &&
			!completed.started() &&
			!completed.queued(),
	);
	terminal(completed.id, "Completed", 2, 40);

	const denied = await create(1);
	await start(denied);
	await denied.wake(1);
	check(
		denied.state()?.reason === "token_limit" &&
			denied.state()?.runs === 0 &&
			!denied.run(1) &&
			!denied.started() &&
			!denied.queued(),
	);
	terminal(denied.id, "Stopped · Token cap reached", 0, 0, 1);

	for (const action of ["cancel", "recover", "reset"] as const) {
		const goal = await create();
		await start(goal);
		let reserved = 0;
		let interrupted = false;
		answer(null, true, async (signal) => {
			const active = goal.state();
			check(
				active?.activeOccurrence === "1" && active.tokens > 20 && goal.run(1)?.status === "running",
			);
			reserved = active.tokens;
			if (action === "cancel") {
				check((await send(`/goal cancel ${goal.id}`)).includes("confirm"));
				check(goal.state()?.activeOccurrence === "1");
				check((await send(`/goal cancel ${goal.id} confirm`)) === `Cancelled ${goal.id}.`);
				interrupted = signal.aborted;
			} else if (action === "recover") {
				const reopened = openExecutor(new Runs(storage, limits, {}, "UTC"));
				reopened.recoverInterrupted();
				check(goal.state()?.reason === "interrupted");
				await deliveries.resume();
				await goal.wake(1, reopened);
				terminal(goal.id, "Stopped · Run interrupted", 1, reserved);
				interrupted = true;
				throw new Error("Synthetic dispatch lost after reservation");
			} else {
				check(
					(await conversations.ownerCommand(`/reset ${name} confirm`)) === `${name} is empty now.`,
				);
				interrupted = signal.aborted && approvals.mcpEpoch(name) !== epoch;
			}
		});
		await goal.wake(1);
		await goal.wake(2);
		check(
			interrupted &&
				reserved > 20 &&
				!goal.started() &&
				!goal.queued() &&
				goal.run(1)?.status === "aborted",
		);
		if (action === "reset") {
			check(
				goal.state() === undefined &&
					!notifications.some((text) => text.startsWith(`Goal ${goal.id} `)),
			);
		} else {
			const state = goal.state();
			check(
				state?.reason === (action === "cancel" ? "cancelled" : "interrupted") &&
					state.activeOccurrence === null &&
					state.progress === null &&
					state.tokens === reserved,
			);
			terminal(
				goal.id,
				action === "cancel" ? "Cancelled" : "Stopped · Run interrupted",
				1,
				reserved,
			);
		}
	}
	return (
		dispatchCount() === 5 &&
		sentCount() === 4 &&
		schedules.size === 0 &&
		storage.sql.exec("SELECT id FROM deliveries").toArray().length === 4
	);
}
