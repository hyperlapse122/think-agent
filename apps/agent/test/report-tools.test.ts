import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { ReportTools } from "../src/report-tools.ts";
import { deliver, fakeTelegram, mcpResponse, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

const main = () => getAgentByName(exports.Assistant, "main");
const report = { mode: "report", text: "Check orchards" } as const;
const cron = "0 0 1 1 *";
const activeRequest = (prompt: string, request: string) =>
	prompt.slice(prompt.lastIndexOf('"role":"user"')).includes(`Request: ${request}\\n`);
let messageId = 100_000;

async function command(text: string, id = ++messageId, forwarded = false) {
	const owner = update(id, text);
	const message = forwarded ? { ...owner.message, forward_date: 1 } : owner.message;
	return (await (await deliver({ ...owner, message })).json<{ text: string }>()).text;
}

async function schedule(
	payload: { mode: "report" | "message"; text: string; conversation?: string } = report,
) {
	return runInDurableObject(await main(), (agent) =>
		agent.schedule(cron, "deliverReminder", payload),
	);
}

it("lets the owner inspect, restrict, and clear a report without changing literal reminders", async () => {
	fakeTelegram();
	const job = await schedule();
	const literal = await schedule({ ...report, mode: "message" });
	const tools = `/reminders tools ${job.id}`;
	expect(await command(tools)).toContain("default tools");
	expect(await command(`${tools} set web_search`)).toContain("web_search");
	expect(await command(tools)).toContain("web_search");
	expect(await command(`${tools} set web_search *`)).toContain("Use /reminders tools");
	expect(await command(`${tools} none`, ++messageId, true)).toContain("private chat");
	const stale = ++messageId;
	expect(await command(tools)).toContain("web_search");
	expect(await command(`${tools} none`, stale)).toContain("expired");
	expect(await command(`/reminders tools ${literal.id} none`)).toContain("scheduled reports");
	expect(await command(`${tools} none`)).toContain("No tools");
	expect(await command(`${tools} clear`)).toContain("default tools");
});

it("keeps a queued manual run restricted after clearing and restarting", async () => {
	const sent = fakeTelegram();
	const payload = { ...report, text: "Check the manual orchard report" };
	const job = await schedule(payload);
	model.respond = (prompt) =>
		activeRequest(prompt, payload.text) ? "Manual orchard finished" : undefined;
	const tools = `/reminders tools ${job.id}`;
	expect(await command(`${tools} none`)).toContain("No tools");
	const request = ++messageId;
	expect(await command(`/reminders run ${job.id}`, request)).toContain("Queued");
	expect(await command(`${tools} clear`)).toContain("default tools");
	await abortAllDurableObjects();
	await runInDurableObject(await main(), (agent) => agent.deliverManualReminder(request));
	await vi.waitFor(() => expect(sent.join()).toContain("Manual orchard finished"), {
		timeout: 8000,
	});
	const step = model.prompts.findIndex((prompt) => activeRequest(prompt, payload.text));
	expect(step).toBeGreaterThanOrEqual(0);
	expect(model.tools[step]).toEqual([]);
});

it("denies a stale approval after the report policy tightens, even after clearing and restarting", async () => {
	const sent = fakeTelegram();
	const browser = vi.spyOn(env.BROWSER, "fetch");
	await command("/new restricted-orchard");
	const payload = {
		...report,
		text: "Check the restricted orchard report",
		conversation: "restricted-orchard",
	};
	const job = await schedule(payload);
	const tools = `/reminders tools ${job.id}`;
	expect(await command(`${tools} set browser_open web_search`)).toContain("browser_open");
	const time = Math.floor(Date.now() / 1000);
	const run = `schedule:${job.id}:${time}`;
	let askedForBrowser = false;
	model.respond = (prompt) => {
		if (askedForBrowser || !activeRequest(prompt, payload.text)) {
			return;
		}
		askedForBrowser = true;
		return {
			toolName: "browser_open",
			input: { purpose: "Check the orchard form", domains: ["forms.example.com"] },
		};
	};
	await runInDurableObject(await main(), (agent) =>
		agent.deliverReminder(payload, { ...job, time }),
	);
	await vi.waitFor(() => expect(sent.join()).toContain("Approval needed: Use a browser"), {
		timeout: 8000,
	});
	const browserStep = model.prompts.findIndex((prompt) => activeRequest(prompt, payload.text));
	expect(browserStep).toBeGreaterThanOrEqual(0);
	expect(model.tools[browserStep]).toEqual(["browser_open", "web_search"]);
	const approval = (await command("/approvals")).split(" ")[0];
	expect(await command(`${tools} none`)).toContain("No tools");
	expect(await command(`${tools} clear`)).toContain("default tools");
	await abortAllDurableObjects();
	model.respond = (prompt) =>
		prompt.includes("not allowed for this scheduled report")
			? "Restricted orchard continued"
			: undefined;
	expect(await command(`/approvals approve ${approval}`)).toBe("Approved.");
	await vi.waitFor(() => expect(sent.join()).toContain("Restricted orchard continued"), {
		timeout: 8000,
	});
	const continuation = model.prompts.findLastIndex((prompt) =>
		prompt.includes("not allowed for this scheduled report"),
	);
	expect(model.tools[continuation]).toEqual([]);
	expect(browser).not.toHaveBeenCalled();
	expect(model.prompts[continuation]).toContain("not allowed for this scheduled report");
	await runInDurableObject(await main(), (_agent, { storage }) => {
		const execution = storage.sql
			.exec<{ execution: string }>("SELECT execution FROM approvals WHERE id = ?", approval)
			.one().execution;
		expect(storage.sql.exec("SELECT status, tools FROM runs WHERE id = ?", run).one()).toEqual({
			status: "completed",
			tools: '{"browser_open":1}',
		});
		expect(
			storage.sql
				.exec(
					"SELECT status, tools, report_run FROM runs WHERE id = ?",
					`decision-continue:${execution}`,
				)
				.one(),
		).toEqual({ status: "completed", tools: "{}", report_run: run });
	});
});

it("filters nested codemode discovery and denies a nested tool that was never allowed", async () => {
	const sent = fakeTelegram();
	const payload = { ...report, text: "Check nested orchard tools" };
	const job = await schedule(payload);
	expect(await command(`/reminders tools ${job.id} set codemode`)).toContain("codemode");
	let ranCodemode = false;
	model.respond = (prompt) => {
		if (!activeRequest(prompt, payload.text)) {
			return;
		}
		if (ranCodemode) {
			return "Nested orchard finished";
		}
		ranCodemode = true;
		return {
			toolName: "codemode",
			input: {
				code: 'return { catalog: await api("web_search"), blocked: await tools.web_search({query: "orchards"}).catch(error => error.message) };',
			},
		};
	};
	await runInDurableObject(await main(), (agent) =>
		agent.deliverReminder(payload, { ...job, time: Math.floor(Date.now() / 1000) }),
	);
	await vi.waitFor(() => expect(sent.join()).toContain("Nested orchard finished"), {
		timeout: 8000,
	});
	const codeStep = model.prompts.findIndex((prompt) => activeRequest(prompt, payload.text));
	expect(codeStep).toBeGreaterThanOrEqual(0);
	expect(model.tools[codeStep]).toEqual(["codemode"]);
	const result = model.prompts.findLast((prompt) => activeRequest(prompt, payload.text));
	expect(result).toContain("tools.web_search does not exist");
	expect(result).not.toContain("tools.web_search(args");
});

it("retains the first snapshot across failed dispatch retries and narrows only runs already queued", async () => {
	await runInDurableObject(await main(), (_agent, { storage }) => {
		const run = "schedule:retry:1";
		const fresh = "schedule:retry:2";
		const legacy = "schedule:retry:0";
		const tools = new ReportTools(storage.sql);
		tools.set("retry", ["web_search", "web_fetch"]);
		tools.snapshot("retry", run);
		tools.set("retry", ["web_fetch", "skills"]);
		const reopened = new ReportTools(storage.sql);
		reopened.set("retry", null);
		reopened.snapshot("retry", run);
		reopened.snapshot("retry", fresh);
		expect(reopened.scope(run)).toEqual(["web_fetch"]);
		expect(reopened.scope(legacy)).toEqual(["web_fetch"]);
		expect(reopened.scope(fresh)).toBeNull();
	});
});

it("gives a delegated task only tools its owning report can use", async () => {
	const sent = fakeTelegram();
	const search = vi
		.spyOn(env.AI, "websearch")
		.mockImplementation(async () => Response.json({ items: [] }));
	await command("/new delegate-orchard");
	const payload = { ...report, conversation: "delegate-orchard" };
	const job = await schedule(payload);
	expect(await command(`/reminders tools ${job.id} set delegate`)).toContain("delegate");
	const task = "Read the orchard prices";
	let triedChildTool = false;
	let delegated = false;
	model.respond = (prompt) => {
		if (prompt.includes("You do one task") && prompt.includes(task)) {
			if (!triedChildTool) {
				triedChildTool = true;
				return { toolName: "web_search", input: { query: "orchards" } };
			}
		} else if (!delegated && prompt.includes("Check orchards")) {
			delegated = true;
			return {
				toolName: "delegate",
				input: { request: { operation: "start", goal: "Review orchards", tasks: [task] } },
			};
		}
		return "Orchard task completed";
	};
	const time = Math.floor(Date.now() / 1000);
	const run = `schedule:${job.id}:${time}`;
	await runInDurableObject(await main(), (agent) =>
		agent.deliverReminder(payload, { ...job, time }),
	);
	await vi.waitFor(() => expect(sent.join()).toContain("Orchard task completed"), {
		timeout: 8000,
	});
	await vi.waitFor(
		() => {
			const index = model.prompts.findIndex(
				(prompt) => prompt.includes("You do one task") && prompt.includes(task),
			);
			expect(index).toBeGreaterThanOrEqual(0);
			expect(model.tools[index]).toEqual([]);
		},
		{ timeout: 8000 },
	);
	await vi.waitFor(
		() => {
			const combined = model.prompts.findIndex((prompt) =>
				prompt.includes("Combine these results into one answer"),
			);
			expect(combined).toBeGreaterThanOrEqual(0);
			expect(model.tools[combined]).toEqual(["delegate"]);
		},
		{ timeout: 8000 },
	);
	expect(search).not.toHaveBeenCalled();
	await runInDurableObject(await main(), (_agent, { storage }) => {
		expect(storage.sql.exec("SELECT status, tools FROM runs WHERE id = ?", run).one()).toEqual({
			status: "completed",
			tools: '{"delegate":1}',
		});
		expect(
			storage.sql.exec("SELECT origin, status, tools FROM runs WHERE parent = ?", run).one(),
		).toEqual({ origin: "delegate", status: "completed", tools: "{}" });
	});
});

it("intersects MCP discovery and dispatch with each selected target and its current grant", async () => {
	const calls: Array<string> = [];
	const sent = fakeTelegram(async (url, request) => {
		if (url.hostname !== "report-tools.test") {
			return new Response(null, { status: 404 });
		}
		return mcpResponse(request, { tools: {} }, (method, { name }) => {
			if (method === "tools/list") {
				return {
					tools: ["find_price", "change_price"].map((tool) => ({
						name: tool,
						description: tool,
						inputSchema: { type: "object" },
					})),
				};
			}
			if (method === "tools/call") {
				calls.push(name);
				return { content: [{ type: "text", text: "Orchard price found" }] };
			}
		});
	});
	await command("/new mcp-orchard");
	const payload = { ...report, conversation: "mcp-orchard" };
	const job = await schedule(payload);
	await command("/mcp add orchard https://report-tools.test/mcp");
	expect(await command("/mcp trust orchard *")).toContain("find_price [auto]");
	expect(await command(`/reminders tools ${job.id} set mcp mcp:orchard:find_price`)).toContain(
		"find_price",
	);
	model.toolCalls.push(
		{ toolName: "mcp", input: { request: { operation: "list" } } },
		{
			toolName: "mcp",
			input: { request: { operation: "call", server: "orchard", tool: "change_price", input: {} } },
		},
		{
			toolName: "mcp",
			input: { request: { operation: "call", server: "orchard", tool: "find_price", input: {} } },
		},
	);
	model.answer = "MCP orchard completed";
	await runInDurableObject(await main(), (agent) =>
		agent.deliverReminder(payload, { ...job, time: Math.floor(Date.now() / 1000) }),
	);
	await vi.waitFor(() => expect(sent.join()).toContain("MCP orchard completed"), { timeout: 8000 });
	expect(calls).toEqual(["find_price"]);
	expect(model.prompts[1]).toContain("find_price");
	expect(model.prompts[1]).not.toContain("change_price");
	expect(model.prompts.at(-1)).toContain("not allowed for this scheduled report");
	expect(model.prompts.at(-1)).toContain("Orchard price found");

	expect(await command("/mcp revoke orchard find_price")).toContain("find_price [off]");
	model.toolCalls.push({
		toolName: "mcp",
		input: { request: { operation: "call", server: "orchard", tool: "find_price", input: {} } },
	});
	model.answer = "MCP orchard revoked";
	await runInDurableObject(await main(), (agent) =>
		agent.deliverReminder(payload, { ...job, time: Math.floor(Date.now() / 1000) - 5 }),
	);
	await vi.waitFor(() => expect(sent.join()).toContain("MCP orchard revoked"), { timeout: 8000 });
	expect(calls).toEqual(["find_price"]);
	expect(model.prompts.at(-1)).toContain("owner has not allowed this tool");
});

it("blocks a tool removed after it was advertised to an in-flight report", async () => {
	const sent = fakeTelegram();
	const search = vi
		.spyOn(env.AI, "websearch")
		.mockImplementation(async () => Response.json({ items: [] }));
	await command("/new stale-orchard");
	const payload = { ...report, text: "Check the stale orchard", conversation: "stale-orchard" };
	const job = await schedule(payload);
	const setting = `/reminders tools ${job.id}`;
	expect(await command(`${setting} set web_search`)).toContain("web_search");
	const hold = Promise.withResolvers<void>();
	model.hold = hold.promise;
	model.toolCalls.push({ toolName: "web_search", input: { query: "orchards" } });
	const time = Math.floor(Date.now() / 1000);
	const run = `schedule:${job.id}:${time}`;
	const ledger = async () =>
		runInDurableObject(await main(), (_agent, { storage }) =>
			storage.sql.exec("SELECT origin, status, tools FROM runs WHERE id = ?", run).one(),
		);
	try {
		await runInDurableObject(await main(), (agent) =>
			agent.deliverReminder(payload, { ...job, time }),
		);
		await vi.waitFor(() => expect(model.tools[0]).toEqual(["web_search"]), { timeout: 8000 });
		expect(await ledger()).toEqual({ origin: "schedule", status: "running", tools: "{}" });
		expect(await command(`${setting} none`)).toContain("No tools");
		expect(await command(`${setting} clear`)).toContain("default tools");
	} finally {
		hold.resolve();
	}
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 8000 });
	expect(search).not.toHaveBeenCalled();
	expect(model.tools.at(-1)).toEqual([]);
	expect(model.prompts.at(-1)).toContain("not allowed for this scheduled report");
	expect(await ledger()).toEqual({
		origin: "schedule",
		status: "completed",
		tools: '{"web_search":1}',
	});
});
