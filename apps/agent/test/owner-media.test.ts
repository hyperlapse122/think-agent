import "../src/index.ts";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { ask, deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

function fakeMedia(content = "notes") {
	const sent = fakeTelegram();
	const originalFetch = fetch;
	const download = vi.fn(() => new Response(content));
	const sendVoice = vi.fn(async (request: Request) => {
		expect((await request.formData()).get("voice")).toBeTruthy();
		return Response.json({ ok: true });
	});
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const { pathname } = new URL(request.url);
		if (pathname.endsWith("/getFile")) {
			return Response.json({ ok: true, result: { file_path: "files/test.dat" } });
		}
		if (pathname.endsWith("/test.dat")) {
			return download();
		}
		if (pathname.endsWith("/sendVoice")) {
			return sendVoice(request);
		}
		return originalFetch(input, init);
	});
	return { sent, download, sendVoice };
}

function voice(id: number, duration = 10, sender = 42, chat = "private") {
	const {
		message: { text: _text, ...message },
		...body
	} = update(id, "", sender, chat);
	return { ...body, message: { ...message, voice: { file_id: "file", duration } } };
}

it("transcribes the owner's voice once and shares the existing text session", async () => {
	const { sent, download } = fakeMedia();
	const ai = vi.spyOn(env.AI, "run").mockResolvedValue({ text: "voice question" });
	await deliver(voice(100));
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });
	await deliver(voice(100));
	await ask(101, "follow-up", sent);
	expect(model.prompts).toHaveLength(2);
	expect(model.prompts[1]).toContain("voice question");
	expect(ai).toHaveBeenCalledTimes(1);
	expect(download).toHaveBeenCalledTimes(1);
});

it("blocks unauthenticated, non-owner, group and overlong voice before download", async () => {
	const { download } = fakeMedia();
	const ai = vi.spyOn(env.AI, "run");
	expect((await deliver(voice(102), "wrong")).status).toBe(401);
	await deliver(voice(103, 10, 43));
	await deliver(voice(104, 10, 42, "group"));
	expect(await (await deliver(voice(105, 61))).text()).toContain("60 seconds");
	expect(download).not.toHaveBeenCalled();
	expect(ai).not.toHaveBeenCalled();
});

it("adds UTF-8 text with its caption and rejects oversized streamed files", async () => {
	const { sent } = fakeMedia("attachment body");
	const {
		message: { text: _text, ...message },
		...body
	} = update(106, "");
	const document = { file_id: "file", mime_type: "text/plain" };
	const attachment = { ...body, message: { ...message, caption: "summarize", document } };
	await deliver(attachment);
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });
	expect(model.prompts[0]).toContain("attachment body");
	expect(model.prompts[0]).toContain("summarize");

	fakeMedia("x".repeat(8193));
	const response = await deliver({ ...attachment, update_id: 107 });
	expect(await response.text()).toContain("couldn't process");
});

it("synthesizes explicit speech and preserves the chat on failure", async () => {
	const { sendVoice, sent } = fakeMedia();
	const ai = vi.spyOn(env.AI, "run").mockImplementationOnce(async () => {
		const audio = new Response("mp3");
		return { ok: audio.ok, headers: audio.headers, body: audio.body };
	});
	ai.mockRejectedValueOnce(new Error("unavailable"));
	await deliver(update(108, "/speak hello"));
	await deliver(update(108, "/speak hello"));
	expect(sendVoice).toHaveBeenCalledTimes(1);
	expect(await (await deliver(update(109, "/speak hello"))).text()).toContain("couldn't process");
	await deliver(update(110, "ping"));
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });
	expect(model.prompts).toHaveLength(1);
});

it("caps owner media attempts before any further provider calls", async () => {
	const { download } = fakeMedia();
	const ai = vi.spyOn(env.AI, "run");
	for (let id = 200; id < 220; id++) {
		await deliver(voice(id, 61));
	}
	expect(await (await deliver(voice(220))).text()).toContain("media limit");
	expect(download).not.toHaveBeenCalled();
	expect(ai).not.toHaveBeenCalled();
});

it("retries failed forwarding and suppresses only successful media deliveries", async () => {
	fakeMedia();
	const ai = vi.spyOn(env.AI, "run").mockResolvedValue({ text: "retry me" });
	const assistant = await getAgentByName(exports.Assistant, "media-retry");
	await runInDurableObject(assistant, async (instance) => {
		const forward = vi
			.spyOn(instance, "fetch")
			.mockResolvedValueOnce(new Response(null, { status: 503 }))
			.mockRejectedValueOnce(new Error("interrupted"))
			.mockResolvedValue(new Response(null));
		const submit = () =>
			instance.handleOwnerMedia(
				voice(300),
				new Request("https://example.org/", { method: "POST" }),
			);
		expect((await submit()).status).toBe(503);
		await expect(submit()).rejects.toThrow("interrupted");
		expect((await submit()).ok).toBe(true);
		expect((await submit()).ok).toBe(true);
		expect(forward).toHaveBeenCalledTimes(3);
		expect(ai).toHaveBeenCalledTimes(3);
	});
});
