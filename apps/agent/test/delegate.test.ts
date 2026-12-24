import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { ask, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

const main = () => getAgentByName(exports.Assistant, "main");
const start = (...tasks: Array<string>) => ({
	toolName: "delegate",
	input: { request: { operation: "start", goal: "Compare hosts", tasks } },
});
const childPrompts = () => model.prompts.filter((prompt) => prompt.includes("You do one task"));

it("fans out, combines the results in one message and gives children no way to act", async () => {
	const sent = fakeTelegram();
	model.toolCalls.push(start("Check host A", "Check host B"));
	await ask(1001, "Compare the hosts", sent);
	await vi.waitFor(() => expect(model.prompts.at(-1)).toContain("Combine these results"), {
		timeout: 10_000,
	});
	// A slow answer starts as "..." and is edited, which is still one message.
	const messages = () => sent.filter((body) => !body.includes('"message_id"'));
	await vi.waitFor(() => expect(messages()).toHaveLength(2), { timeout: 5000 });
	await scheduler.wait(500);
	expect(messages()).toHaveLength(2);
	expect(childPrompts()).toHaveLength(2);
	const tools =
		model.tools[
			model.prompts.findIndex(
				(prompt) => prompt.includes("Check host B") && prompt.includes("You do one task"),
			)
		];
	expect(tools).toContain("web_search");
	expect(tools).toContain("second_brain__recall");
	expect(tools).not.toContain("second_brain__remember");
	expect(tools).not.toContain("memory_admin");
	expect(tools).not.toContain("delegate");
	expect(tools).not.toContain("write");
	expect(tools).not.toContain("edit");
	expect(tools).not.toContain("delete");
});

it("finishes once when a restart cuts the children off", { timeout: 60_000 }, async () => {
	fakeTelegram();
	model.toolCalls.push(start("Slow task C", "Slow task D"));
	const gate = Promise.withResolvers<void>();
	model.hold = (prompt) => (prompt.includes("You do one task") ? gate.promise : undefined);
	await deliver(update(1002, "Compare again"));
	await vi.waitFor(() => expect(childPrompts().length).toBeGreaterThan(0), { timeout: 8000 });
	await abortAllDurableObjects();
	model.hold = undefined;
	model.answer = "combined answer";
	await runInDurableObject(await main(), () => {});
	await vi.waitFor(
		async () => {
			const delivered = await runInDurableObject(await main(), (_instance, { storage }) =>
				storage.sql
					.exec(
						`SELECT DISTINCT delegations.work, deliveries.state FROM delegations
						JOIN deliveries ON deliveries.key = 'turn:delegate:' || delegations.work
						WHERE task LIKE 'Slow task%' AND delegations.state = 'completed'`,
					)
					.toArray(),
			);
			expect(delivered).toMatchObject([{ state: "sent" }]);
		},
		{ timeout: 40_000, interval: 500 },
	);
	gate.resolve();
});

it("drops late results after a cancel", async () => {
	fakeTelegram();
	model.toolCalls.push(start("Task E", "Task F"));
	const gate = Promise.withResolvers<void>();
	model.hold = (prompt) => (prompt.includes("You do one task") ? gate.promise : undefined);
	await deliver(update(1003, "Compare once more"));
	await vi.waitFor(() => expect(childPrompts()).toHaveLength(2), { timeout: 8000 });
	const reply = await deliver(update(1004, "/stop"));
	expect((await reply.json<{ text: string }>()).text).toBe("Stopped, with 2 delegated tasks.");
	model.hold = undefined;
	gate.resolve();
	await scheduler.wait(1500);
	const rows = await runInDurableObject(await main(), (_instance, { storage }) =>
		storage.sql
			.exec(
				`SELECT delegations.state, result, deliveries.id FROM delegations
				LEFT JOIN deliveries ON deliveries.key = 'turn:delegate:' || delegations.work
				WHERE task IN ('Task E', 'Task F')`,
			)
			.toArray(),
	);
	const dropped = { state: "cancelled", result: null, id: null };
	expect(rows).toEqual([dropped, dropped]);
});

it("stops the children at the budget of the run that started them", async () => {
	const sent = fakeTelegram();
	model.toolCalls.push(start("Task G", "Task H"));
	await runInDurableObject(await main(), (instance, { storage }) => {
		// Leave no room for a child's output after the first call.
		storage.sql.exec("DELETE FROM runs");
		void instance;
	});
	model.inputTokens = 995_000;
	await deliver(update(1005, "Spend it all"));
	await vi.waitFor(() => expect(sent.join()).toContain("limit of 1000000 tokens"), {
		timeout: 10_000,
	});
	expect(childPrompts()).toHaveLength(0);
	// The turn that reports the failed tasks would otherwise answer in the next test.
	await vi.waitFor(() => expect(sent.join()).toContain('"markdown":"pong"'), { timeout: 10_000 });
});

it(
	"starts the tasks that a restart cut off before their agents existed",
	{ timeout: 40_000 },
	async () => {
		const sent = fakeTelegram();
		await runInDurableObject(await main(), (_instance, { storage }) => {
			for (const task of ["Orphan task E", "Orphan task F"]) {
				storage.sql.exec(
					`INSERT INTO delegations (run, work, conversation, goal, parent, task, urls, created)
				VALUES (?, 'orphans', 'main', 'Compare hosts', 'orphan-parent', ?, '[]', ?)`,
					`delegate:${crypto.randomUUID()}`,
					task,
					Date.now(),
				);
			}
		});
		await abortAllDurableObjects();
		model.answer = "orphans combined";
		const woken = Date.now();
		await runInDurableObject(await main(), () => {});
		expect(Date.now() - woken).toBeLessThan(5000);
		await vi.waitFor(() => expect(sent.join()).toContain("orphans combined"), { timeout: 20_000 });
		expect(sent.filter((body) => body.includes("orphans combined"))).toHaveLength(1);
	},
);

it("blocks a child result before storing it or adding it to the combining turn", async () => {
	const sent = fakeTelegram();
	const credential = "ghp_" + "d".repeat(36);
	model.toolCalls.push(start("Credential task", "Safe task"));
	model.respond = (prompt) => {
		if (prompt.includes("You do one task")) {
			return prompt.includes("Credential task")
				? "x".repeat(19_985) + " " + credential
				: "Safe child result.";
		}
		if (prompt.includes("Combine these results") && prompt.includes("Safe child result.")) {
			return "Synthetic combined answer.";
		}
		return model.toolCalls.shift() ?? "Tasks started.";
	};
	await ask(1006, "Start the synthetic tasks", sent, "Tasks started.");
	await vi.waitFor(() => expect(sent.join()).toContain("Synthetic combined answer."), {
		timeout: 10_000,
	});
	const combine = model.prompts.find(
		(prompt) => prompt.includes("Combine these results") && prompt.includes("Safe child result."),
	);
	expect(combine?.includes("ghp_")).toBe(false);
	expect(combine).toContain("Safe child result.");
	expect(combine).toContain("Content blocked by the credential scan.");
	await runInDurableObject(await main(), (_instance, { storage }) => {
		const row = storage.sql
			.exec("SELECT result FROM delegations WHERE task = ?", "Credential task")
			.one();
		expect(row.result).toBe("Content blocked by the credential scan.");
	});
});
