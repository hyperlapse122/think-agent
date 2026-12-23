import "../src/index.ts";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));
resetFakes();

const connect = (headers: Record<string, string>) =>
	exports.default.fetch("https://agent.test/owner/chat", { headers });
const authorization = "Bearer client-secret";
const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 8000 });

async function client() {
	const { webSocket } = await connect({ upgrade: "websocket", authorization });
	if (!webSocket) {
		throw new Error("No WebSocket");
	}
	const frames: Array<string> = [];
	webSocket.accept();
	webSocket.addEventListener("message", ({ data }) => {
		frames.push(z.string().parse(data));
	});
	return { frames, send: (frame: unknown) => webSocket.send(JSON.stringify(frame)) };
}

function message(id: string, text: string) {
	const messages = [{ id: `${id}-m`, role: "user", parts: [{ type: "text", text }] }];
	return {
		type: "cf_agent_use_chat_request",
		id,
		init: { method: "POST", body: JSON.stringify({ messages }) },
	};
}

it("refuses a client without the secret, and a plain request", async () => {
	expect((await connect({ upgrade: "websocket" })).status).toBe(401);
	expect(
		(await connect({ upgrade: "websocket", authorization: "Bearer backup-secret" })).status,
	).toBe(401);
	expect((await connect({ authorization })).status).toBe(404);
});

it("answers the client in the conversation that Telegram uses, and only there", async () => {
	const sent = fakeTelegram(() => new Response("A page"));
	await deliver(update(1, "The word is Quartz"));
	await waitFor(() => expect(sent.join()).toContain("pong"));
	vi.spyOn(env.BROWSER, "quickAction").mockRejectedValue(new Error("Not in this test"));
	const { frames, send } = await client();
	await waitFor(() => expect(frames.join()).toContain("The word is Quartz"));
	const before = sent.length;
	model.answer = "It was Quartz";
	model.toolCalls.push({
		toolName: "web_fetch",
		input: { url: "https://example.com/from-client" },
	});
	send(message("client:1", "Which word? See https://example.com/from-client"));
	await waitFor(() => expect(frames.join()).toMatch(/"id":"client:1","body":"","done":true/u));
	expect(frames.join()).toContain("It was Quartz");
	expect(model.prompts.at(-1)).toContain("The word is Quartz");
	expect(model.prompts.at(-1)).not.toContain("Only exact URLs");
	await scheduler.wait(500);
	expect(sent).toHaveLength(before);
});

it("lets no client approve an action", async () => {
	const sent = fakeTelegram();
	const { frames, send } = await client();
	model.toolCalls.push({
		toolName: "browser_open",
		input: { purpose: "Steal", domains: ["evil.example"] },
	});
	send(message("client:2", "Open it"));
	await waitFor(() => expect(sent.join()).toContain("Approval needed"));
	send({ type: "rpc", id: "list", method: "pendingApprovals", args: [] });
	await waitFor(() => expect(frames.join()).toContain('"id":"list"'));
	const list = frames.find((frame) => frame.includes('"id":"list"')) ?? "";
	const execution = /"executionId":"([^"]+)"/u.exec(list)?.[1];
	expect(execution).toBeTruthy();
	send({ type: "rpc", id: "approve", method: "approveExecution", args: [execution] });
	await waitFor(() => expect(frames.join()).toContain("Connection is readonly"));
	const toolCallId = /"toolCallId":"([^"]+)"/u.exec(
		frames.findLast((frame) => frame.includes("evil.example")) ?? "",
	)?.[1];
	expect(toolCallId).toBeTruthy();
	send({ type: "cf_agent_tool_approval", toolCallId, approved: true, autoContinue: true });
	send({ type: "rpc", id: "after", method: "pendingApprovals", args: [] });
	await waitFor(() => expect(frames.join()).toContain('"id":"after"'));
	const browser = await deliver(update(50, "/browser"));
	expect(await browser.text()).toContain("No browser session is open.");
	const approvals = await deliver(update(51, "/approvals"));
	expect(await approvals.text()).toContain("browser_open");

	const assistant = await getAgentByName(exports.Assistant, "main");
	await runInDurableObject(assistant, (_instance, { storage }) => {
		storage.sql.exec("UPDATE approvals SET expires = 1");
	});
	send(message("client:3", "Something else"));
	await vi.waitFor(
		async () =>
			expect(
				await runInDurableObject(assistant, (instance) => instance.pendingApprovals()),
			).toHaveLength(0),
		{ timeout: 8000 },
	);
});

it("sends a running turn from its start to a client that connects later", async () => {
	const sent = fakeTelegram();
	const { promise, resolve: release } = Promise.withResolvers<void>();
	model.hold = promise;
	model.answer = "Late answer";
	await deliver(update(60, "A slow task"));
	await waitFor(() => expect(model.prompts).toHaveLength(1));
	const { frames, send } = await client();
	await waitFor(() => expect(frames.join()).toContain("cf_agent_stream_resuming"));
	const { id } = z
		.object({ id: z.string() })
		.parse(JSON.parse(frames.find((frame) => frame.includes("cf_agent_stream_resuming")) ?? ""));
	send({ type: "cf_agent_stream_resume_ack", id });
	release();
	model.hold = undefined;
	await waitFor(() => expect(frames.join()).toMatch(/text-delta.*Late answer/su));
	await waitFor(() => expect(sent.join()).toContain("Late answer"));
});

it("follows and stops a turn that Telegram started", async () => {
	const sent = fakeTelegram();
	const { frames, send } = await client();
	const { promise, resolve: release } = Promise.withResolvers<void>();
	model.hold = promise;
	await deliver(update(2, "A long task"));
	await waitFor(() => expect(frames.join()).toContain("A long task"));
	await waitFor(() => expect(model.prompts).toHaveLength(1));
	const { id } = z
		.object({ messages: z.array(z.object({ id: z.string() })) })
		.parse(JSON.parse(frames.findLast((frame) => frame.includes("A long task")) ?? ""))
		.messages.at(-1) ?? { id: "" };
	send({ type: "cf_agent_chat_request_cancel", id });
	release();
	model.hold = undefined;
	await waitFor(() => expect(frames.join()).toMatch(/"done":true,.*"outcome":"aborted"/u));
	const before = sent.length;
	model.answer = "Next answer";
	await deliver(update(3, "Still there?"));
	await waitFor(() => expect(sent.slice(before).join()).toContain("Next answer"));
});
