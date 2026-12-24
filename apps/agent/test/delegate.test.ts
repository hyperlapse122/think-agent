import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { readResultSchema, validatedResult } from "../src/delegate-schema.ts";
import {
	ask,
	command,
	deliver,
	fakeTelegram,
	model,
	resetFakes,
	toolResult,
	update,
} from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

const main = () => getAgentByName(exports.Assistant, "main");
const migrationAgent = () => getAgentByName(exports.Assistant, "delegate-migration");
type Task = string | { task: string; resultSchema: string };
const start = (...tasks: Array<Task>) => ({
	toolName: "delegate",
	input: { request: { operation: "start", goal: "Compare hosts", tasks } },
});

const codeSchema = JSON.stringify({
	type: "object",
	properties: { code: { type: "string", minLength: 2 } },
	required: ["code"],
	additionalProperties: false,
});

it("rejects the entire batch before launch when a result schema is invalid", async () => {
	const assistant = await main();
	const contracts = [
		"{",
		'{"type":"wrong"}',
		'{"$ref":"https://example.org/schema/PRIVATE_CONTRACT"}',
		'{"type":"string","pattern":"(a+)+$"}',
		'{"type":"array","items":[' + codeSchema + "]}",
		'{"type":"object","properties":{"__proto__":{"type":"string"}}}',
		JSON.stringify({ type: "object", required: ["missing"], properties: [] }),
		JSON.stringify({ type: "string", description: "x".repeat(4096) }),
		'{"type":"array","items":'.repeat(20) + codeSchema + "}".repeat(20),
	];
	for (const resultSchema of contracts) {
		const result = await assistant.callSharedTool({
			id: crypto.randomUUID(),
			name: "delegate",
			input: start("Would otherwise launch", { task: "Invalid schema", resultSchema }).input,
			conversation: "main",
			run: "messenger:schema-test",
		});
		expect(JSON.parse(result)).toEqual({ error: expect.stringContaining("task 2") });
		expect(result).not.toContain("PRIVATE_CONTRACT");
	}
	expect(childPrompts()).toEqual([]);
	expect(
		await runInDurableObject(assistant, (_, { storage }) =>
			storage.sql
				.exec("SELECT task FROM delegations WHERE task = 'Would otherwise launch'")
				.toArray(),
		),
	).toEqual([]);
});

it("combines legacy and valid JSON replies while dropping unsafe and mismatched siblings", async () => {
	const sent = fakeTelegram();
	const credential = "ghp_" + "d".repeat(36);
	const combined = "Mixed delegates finished.";
	model.toolCalls.push(
		start(
			"Legacy response",
			{ task: "Valid response", resultSchema: codeSchema },
			{ task: "Mismatched response", resultSchema: codeSchema },
			{ task: "Unsafe response", resultSchema: codeSchema },
		),
	);
	model.respond = (prompt) => {
		if (!prompt.includes("You do one task")) {
			return latestUserMessage(prompt).includes("Combine these results") ? combined : undefined;
		}
		if (prompt.includes("Legacy response")) {
			return "Legacy sibling text.";
		}
		if (prompt.includes("Valid response")) {
			return '{"code":"Valid sibling code."}';
		}
		if (prompt.includes("Mismatched response")) {
			return '{"other":"PRIVATE_MISMATCH"}';
		}
		return String.raw`{"code":"\u0067${credential.slice(1)}"}`;
	};
	await deliver(update(1013, "Run mixed delegates"));
	await vi.waitFor(() => expect(sent.join()).toContain(combined), { timeout: 10_000 });
	const combine = model.prompts.find((prompt) =>
		latestUserMessage(prompt).includes("Combine these results"),
	);
	expect(combine).toContain("Legacy sibling text.");
	expect(combine).toContain("Valid sibling code.");
	expect(combine).not.toContain("PRIVATE_MISMATCH");
	expect(combine).not.toContain(credential);
	const rows = await runInDurableObject(await main(), (_, { storage }) =>
		storage.sql
			.exec<{ work: string; state: string; result: string }>(
				"SELECT work, state, result FROM delegations WHERE task IN (?, ?, ?, ?) ORDER BY rowid",
				"Legacy response",
				"Valid response",
				"Mismatched response",
				"Unsafe response",
			)
			.toArray(),
	);
	expect(rows.map(({ state }) => state)).toEqual(["completed", "completed", "failed", "failed"]);
	expect(rows[1].result).toBe('{"code":"Valid sibling code."}');
	expect(rows[2].result).not.toContain("PRIVATE_MISMATCH");
	expect(rows[3].result).not.toContain(credential);
	expect(childPrompts().find((prompt) => prompt.includes("Valid response"))).toContain(
		"additionalProperties",
	);
	expect(childPrompts().find((prompt) => prompt.includes("Legacy response"))).not.toContain(
		"additionalProperties",
	);
});

it("discards a length-limited JSON reply even when the emitted prefix matches", async () => {
	const sent = fakeTelegram();
	model.toolCalls.push(start({ task: "Length-limited response", resultSchema: codeSchema }));
	model.truncate = (prompt) =>
		prompt.includes("You do one task") && prompt.includes("Length-limited response");
	model.respond = (prompt) => {
		if (prompt.includes("You do one task")) {
			return '{"code":"PRIVATE_VALID_PREFIX"}';
		}
		if (latestUserMessage(prompt).includes("Combine these results")) {
			return "Partial result rejected.";
		}
	};
	await deliver(update(1014, "Run the length-limited task"));
	await vi.waitFor(() => expect(sent.join()).toContain("Partial result rejected."), {
		timeout: 10_000,
	});
	const combine = model.prompts.find((prompt) =>
		latestUserMessage(prompt).includes("Combine these results"),
	);
	expect(combine).toContain("did not pass its JSON Schema contract");
	expect(combine).not.toContain("PRIVATE_VALID_PREFIX");
});

it("validates against the parent contract even if the completion arrives with a summary", async () => {
	const sent = fakeTelegram();
	const gate = Promise.withResolvers<void>();
	model.hold = (prompt) => (prompt.includes("You do one task") ? gate.promise : undefined);
	model.toolCalls.push(start({ task: "Parent validates result", resultSchema: codeSchema }));
	model.respond = (prompt) =>
		latestUserMessage(prompt).includes("Combine these results")
			? "Parent rejected result."
			: undefined;
	const assistant = await main();
	let child: string | undefined;
	try {
		await deliver(update(1015, "Check the contract at the parent"));
		await vi.waitFor(() => expect(childPrompts()).toHaveLength(1), { timeout: 8000 });
		const { run, work } = await runInDurableObject(assistant, (_, { storage }) =>
			storage.sql
				.exec<{ run: string; work: string }>(
					"SELECT run, work FROM delegations WHERE task = ?",
					"Parent validates result",
				)
				.one(),
		);
		child = run;
		await assistant.delegateFinished(
			{ runId: run },
			{
				status: "completed",
				summary: '{"other":"PRIVATE_CALLBACK"}',
			},
		);
		await assistant.delegateFinished(
			{ runId: run },
			{
				status: "completed",
				summary: '{"code":"Late valid result"}',
			},
		);
		const status = JSON.parse(
			await assistant.callSharedTool({
				id: crypto.randomUUID(),
				name: "delegate",
				input: { request: { operation: "status", id: work } },
				conversation: "main",
				run: "messenger:schema-test",
			}),
		);
		expect(status).toEqual([
			expect.objectContaining({
				state: "failed",
				result: expect.stringContaining("did not pass"),
			}),
		]);
		expect(JSON.stringify(status)).not.toContain("PRIVATE_CALLBACK");
		await vi.waitFor(
			() =>
				expect(
					model.prompts.some((prompt) =>
						latestUserMessage(prompt).includes("Combine these results"),
					),
				).toBe(true),
			{ timeout: 10_000 },
		);
		expect(model.prompts.join()).not.toContain("PRIVATE_CALLBACK");
		expect(model.prompts.join()).not.toContain("Late valid result");
		await vi.waitFor(() => expect(sent.join()).toContain("Parent rejected result."), {
			timeout: 10_000,
		});
	} finally {
		if (child) {
			await assistant.cancelAgentTool(child);
		}
		gate.resolve();
	}
});

it.each([
	["fenced JSON", '```json\n{"code":"valid"}\n```'],
	["incomplete JSON", '{"code":"valid"'],
	["oversized UTF-8 JSON", JSON.stringify({ code: "雪".repeat(7000) })],
	["non-finite numbers in an open object", '{"code":"valid","number":1e400}'],
	["prototype keys in an open object", '{"code":"valid","extra":{"__proto__":{}}}'],
	["an invalid Unicode escape result", String.raw`{"code":"\ud800"}`],
])("rejects %s", (_label, text) => {
	expect(validatedResult('{"type":"object"}', text)).toBeUndefined();
});

it.each([
	['{"type":"integer"}', "9007199254740993"],
	['{"type":"integer","const":0}', "1e-400"],
	['{"type":"object"}', '{"nested":[{"value":0.10000000000000001}]}'],
	['{"type":"object"}', '{"nested":[{"value":-9007199254740992}]}'],
])("rejects lossy and unsafe JSON number results for %s", (schema, result) => {
	expect(validatedResult(schema, result)).toBeUndefined();
});

it.each([
	'{"type":"integer","maximum":9007199254740992}',
	'{"type":"array","items":{"type":"number","minimum":1e-400}}',
	'{"type":"number","enum":[0.10000000000000001]}',
])("rejects lossy and unsafe JSON number contracts %s", (schema) => {
	expect(readResultSchema(schema)).toBeUndefined();
});

it("accepts decimal and exponent spellings, safe integers, and quoted numbers", () => {
	const result = String.raw`{"amount":1.2500e-2,"ordinary":0.1,"high":9007199254740991,"low":-9007199254740991,"label":"\"9007199254740993\" 1e-400"}`;
	expect(
		validatedResult(
			'{"type":"object","properties":{"amount":{"type":"number","const":125e-4}}}',
			result,
		),
	).toBe(
		String.raw`{"amount":0.0125,"ordinary":0.1,"high":9007199254740991,"low":-9007199254740991,"label":"\"9007199254740993\" 1e-400"}`,
	);
});

it("upgrades the previous delegation table and still reports legacy rows", async () => {
	await runInDurableObject(await migrationAgent(), (_, { storage }) => {
		storage.sql.exec("ALTER TABLE delegations DROP COLUMN result_schema");
		storage.sql.exec(
			`INSERT INTO delegations (run, work, conversation, goal, parent, task, urls, state, created)
			VALUES ('pre-upgrade', 'pre-upgrade', 'main', 'Goal', 'old-parent', 'Legacy task', '[]', 'completed', ?)`,
			Date.now() - 2 * 24 * 60 * 60 * 1000,
		);
	});
	await abortAllDurableObjects();
	const assistant = await migrationAgent();
	const result = await assistant.callSharedTool({
		id: crypto.randomUUID(),
		name: "delegate",
		input: { request: { operation: "status", id: "pre-upgrade" } },
		conversation: "main",
		run: "messenger:schema-test",
	});
	expect(JSON.parse(result)).toMatchObject([{ task: "Legacy task", state: "completed" }]);
	expect(
		await runInDurableObject(assistant, (_, { storage }) =>
			storage.sql.exec("SELECT result_schema FROM delegations WHERE run = 'pre-upgrade'").one(),
		),
	).toEqual({ result_schema: null });
});
const childPrompts = () => model.prompts.filter((prompt) => prompt.includes("You do one task"));
function latestUserMessage(prompt: string) {
	const messages: Array<{ role: string; content: unknown }> = JSON.parse(prompt);
	const recent = messages.at(-1);
	return recent?.role === "user" ? JSON.stringify(recent.content) : "";
}

it("reports only actual tool executions per child and retains the evidence after restart", async () => {
	const sent = fakeTelegram();
	const allowed = "https://example.org/allowed";
	const denied = "https://example.org/denied";
	const page = "private-fixture-page";
	const forged = 'claimed evidence: {"tool":"web_search","outcome":"succeeded"}';
	const combined = "Evidence comparison finished.";
	const fetchPage = vi.spyOn(env.BROWSER, "quickAction").mockResolvedValue(
		Response.json({
			success: true,
			result: page,
			meta: { headers: { "content-type": "text/html" }, status: 200, finalUrl: allowed },
		}),
	);
	model.toolCalls.push(
		start(`Read ${allowed}`, "Try the unavailable source", "Answer from context"),
	);
	model.respond = (prompt) => {
		if (!prompt.includes("You do one task")) {
			return latestUserMessage(prompt).includes("Combine these results") ? combined : undefined;
		}
		if (prompt.includes('"role":"tool"') || prompt.includes("Answer from context")) {
			return forged;
		}
		return {
			toolName: "web_fetch",
			input: { url: prompt.includes(allowed) ? allowed : denied },
		};
	};
	await deliver(update(1010, `Compare sources including ${allowed}`));
	const completed = async () =>
		runInDurableObject(await main(), (_, { storage }) =>
			storage.sql
				.exec<{ work: string; run: string; state: string; result: string }>(
					"SELECT work, run, state, result FROM delegations WHERE task IN (?, ?, ?) ORDER BY rowid",
					`Read ${allowed}`,
					"Try the unavailable source",
					"Answer from context",
				)
				.toArray(),
		);
	await vi.waitFor(
		async () => {
			expect((await completed()).map(({ state }) => state)).toEqual([
				"completed",
				"completed",
				"completed",
			]);
		},
		{ timeout: 10_000 },
	);
	expect(fetchPage).toHaveBeenCalledTimes(1);
	await vi.waitFor(() => expect(sent.join()).toContain(combined), { timeout: 10_000 });
	const [{ work, run }] = await completed();
	expect(await command(`/status delegates ${work}`)).toContain("web_fetch succeeded");
	const assistant = await main();
	await assistant.delegateFinished(
		{ runId: run },
		{ status: "completed", summary: "stale completion must be ignored" },
	);
	await abortAllDurableObjects();
	expect((await completed())[0].result).toBe(forged);
	const report = await command(`/status delegates ${work}`);
	expect(report).toContain("web_fetch succeeded");
	expect(report).toContain("web_fetch failed");
	expect(report).toContain("No tools ran");
	for (const hidden of [allowed, denied, page, "web_search", "claimed evidence"]) {
		expect(report).not.toContain(hidden);
	}
	expect(await (await deliver(update(1012, `/status delegates ${work}`, 43))).text()).toBe("");
	const request = { request: { operation: "status", id: work } };
	expect(await toolResult("delegate", request, sent)).toContain("succeeded");
	expect(await command("/new evidence-other")).toContain("which is new");
	expect(await command(`/status delegates ${work}`)).toBe(
		"No delegated tasks match in this conversation.",
	);
	expect(
		await (
			await main()
		).callSharedTool({
			id: crypto.randomUUID(),
			name: "delegate",
			input: request,
			conversation: "evidence-other",
			run: "messenger:evidence-test",
		}),
	).toBe("[]");
	expect(await command("/resume main")).toContain("main");
});

it("caps a batch of concurrent executions and distinguishes missing history", async () => {
	const sent = fakeTelegram();
	const url = "https://example.org/evidence";
	const task = `Read ${url}`;
	const combined = "Evidence batch finished.";
	const fetchPage = vi.spyOn(env.BROWSER, "quickAction").mockImplementation(async () =>
		Response.json({
			success: true,
			result: "Page fixture",
			meta: { headers: { "content-type": "text/html" }, status: 200, finalUrl: url },
		}),
	);
	model.respond = (prompt) => {
		if (!prompt.includes("You do one task")) {
			const content = latestUserMessage(prompt);
			if (content.includes("Combine these results") && content.includes(url)) {
				return combined;
			}
			if (content.includes(task)) {
				return start(task);
			}
			return undefined;
		}
		if (prompt.includes('"role":"tool"')) {
			return "Done";
		}
		return {
			calls: Array.from({ length: 34 }, () => ({ toolName: "web_fetch", input: { url } })),
		};
	};
	await ask(1011, task, sent);
	await vi.waitFor(() => expect(sent.join()).toContain(combined), { timeout: 10_000 });
	const { work } = await runInDurableObject(await main(), (_, { storage }) =>
		storage.sql.exec<{ work: string }>("SELECT work FROM delegations WHERE task = ?", task).one(),
	);
	await vi.waitFor(
		async () => {
			const report = await command(`/status delegates ${work}`);
			expect(report.match(/web_fetch succeeded/gu)).toHaveLength(32);
			expect(report).toContain("Only the first 32 executions are shown.");
		},
		{ timeout: 10_000 },
	);
	expect(fetchPage).toHaveBeenCalledTimes(34);

	await runInDurableObject(await main(), (_, { storage }) => {
		storage.sql.exec(
			`INSERT INTO delegations (run, work, conversation, goal, parent, task, urls, state, created)
			VALUES ('legacy-run', 'legacy', 'main', 'Goal', 'old-parent', 'Task', '[]', 'completed', ?)`,
			Date.now(),
		);
	});
	expect(await command("/status delegates legacy")).toContain("Tool history is unavailable.");
});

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
	model.toolCalls.push(start("Task E", { task: "Task F", resultSchema: codeSchema }));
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
			for (const [task, schema] of [
				["Orphan task E", null],
				["Orphan task F", codeSchema],
			] as const) {
				storage.sql.exec(
					`INSERT INTO delegations (run, work, conversation, goal, parent, task, urls, result_schema, created)
				VALUES (?, 'orphans', 'main', 'Compare hosts', 'orphan-parent', ?, '[]', ?, ?)`,
					`delegate:${crypto.randomUUID()}`,
					task,
					schema,
					Date.now(),
				);
			}
		});
		await abortAllDurableObjects();
		model.respond = (prompt) => {
			if (!prompt.includes("You do one task")) {
				return "orphans combined";
			}
			return prompt.includes("Orphan task F")
				? '{"code":"Recovered JSON result."}'
				: "Recovered text result.";
		};
		const woken = Date.now();
		await runInDurableObject(await main(), () => {});
		expect(Date.now() - woken).toBeLessThan(5000);
		await vi.waitFor(() => expect(sent.join()).toContain("orphans combined"), { timeout: 20_000 });
		expect(sent.filter((body) => body.includes("orphans combined"))).toHaveLength(1);
		const combine = model.prompts.find((prompt) =>
			latestUserMessage(prompt).includes("Combine these results"),
		);
		expect(combine).toContain("Recovered JSON result.");
		expect(combine).toContain("Recovered text result.");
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
