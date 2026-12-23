import "../src/index.ts";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { ask, deliver, fakeTelegram, model, resetFakes, spyOnGateway, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

function fakeMedia(content: string | Uint8Array<ArrayBuffer> = "notes") {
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

/** ElevenLabs behind the gateway: transcribes every recording as `text`, and speaks MP3. */
function fakeElevenLabs(text = "voice question") {
	const requests: Array<{ url: string; headers: Headers; body: string }> = [];
	const spy = spyOnGateway().mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		requests.push({ url: request.url, headers: request.headers, body: await request.text() });
		return request.url.includes("/speech-to-text")
			? Response.json({ language_code: "en", language_probability: 1, text })
			: new Response("mp3", { headers: { "content-type": "audio/mpeg" } });
	});
	return { spy, requests };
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
	const { spy, requests } = fakeElevenLabs();
	await deliver(voice(100));
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });
	await deliver(voice(100));
	await ask(101, "follow-up", sent);
	expect(model.prompts).toHaveLength(2);
	expect(model.prompts[1]).toContain("voice question");
	expect(spy).toHaveBeenCalledTimes(1);
	expect(requests[0]?.url).toContain("/think-agent/elevenlabs/v1/speech-to-text");
	expect(requests[0]?.body).toContain("scribe_v3");
	expect(download).toHaveBeenCalledTimes(1);
});

it("blocks unauthenticated, non-owner, group and overlong voice before download", async () => {
	const { download } = fakeMedia();
	const { spy } = fakeElevenLabs();
	expect((await deliver(voice(102), "wrong")).status).toBe(401);
	await deliver(voice(103, 10, 43));
	await deliver(voice(104, 10, 42, "group"));
	expect(await (await deliver(voice(105, 601))).text()).toContain("10 minutes");
	expect(download).not.toHaveBeenCalled();
	expect(spy).not.toHaveBeenCalled();
});

it("says so when a recording has no speech", async () => {
	fakeMedia();
	fakeElevenLabs("");
	expect(await (await deliver(voice(130))).text()).toContain("couldn't hear speech");
	expect(model.prompts).toHaveLength(0);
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

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

function withFile(id: number, fields: object) {
	const {
		message: { text: _text, ...message },
		...body
	} = update(id, "");
	return { ...body, message: { ...message, ...fields } };
}

it("shows the model a photo, and keeps the file for a later question", async () => {
	const { sent, download } = fakeMedia(JPEG);
	const path = "/workspace/inbox/120.jpg";
	const question = "What was in the corner?";
	const gate = Promise.withResolvers<void>();
	model.hold = () => (model.prompts.length === 2 ? gate.promise : undefined);
	model.respond = (prompt) => {
		const followUp = prompt.includes(question);
		const turn = prompt.slice(prompt.lastIndexOf(followUp ? question : "What is this?"));
		if (!turn.includes('"toolName":"read"')) {
			return { toolName: "read", input: { path } };
		}
		return followUp ? "corner reply" : "pong";
	};
	const photo = [
		{ file_id: "small", file_size: 5 },
		{ file_id: "large", file_size: 7 },
	];
	await deliver(withFile(120, { photo, caption: "What is this?" }));
	// Interrupt after the first read. Recovery must answer the original turn first.
	try {
		await vi.waitFor(() => expect(model.prompts).toHaveLength(2), { timeout: 5000 });
		expect(model.prompts[0]).toContain("What is this?");
		expect(model.prompts[0]).toContain(path);
		expect(model.prompts[1]).toContain('"mediaType":"image/jpeg"');
		await abortAllDurableObjects();
	} finally {
		gate.resolve();
	}

	await ask(121, question, sent, "corner reply");
	expect(sent.join()).toContain("pong");
	const prompt = model.prompts.at(-1) ?? "";
	expect(prompt).toContain(question);
	const followUp = prompt.slice(prompt.lastIndexOf(question));
	expect(followUp).toContain('"mediaType":"image/jpeg"');
	expect(followUp).toContain(btoa(String.fromCharCode(...JPEG)));
	expect(download).toHaveBeenCalledTimes(1);
});

it("explains why it refuses a mislabeled or oversized file", async () => {
	const { download } = fakeMedia("plain text");
	const document = { file_id: "file", mime_type: "application/pdf" };
	expect(await (await deliver(withFile(122, { document }))).text()).toContain("valid pdf");
	const large = { ...document, file_size: 4_000_000 };
	expect(await (await deliver(withFile(123, { document: large }))).text()).toContain("3.5 MB");
	expect(download).toHaveBeenCalledTimes(1);
	expect(model.prompts).toHaveLength(0);
});

it("synthesizes explicit speech and preserves the chat on failure", async () => {
	const { sendVoice, sent } = fakeMedia();
	const { spy, requests } = fakeElevenLabs();
	await deliver(update(108, "/speak hello"));
	await deliver(update(108, "/speak hello"));
	expect(sendVoice).toHaveBeenCalledTimes(1);
	expect(requests).toHaveLength(1);
	expect(requests[0]?.url).toContain(
		`/think-agent/elevenlabs/v1/text-to-speech/${env.SPEECH_VOICE}`,
	);
	expect(JSON.parse(requests[0]?.body ?? "")).toMatchObject({
		text: "hello",
		model_id: "eleven_v4_turbo",
	});
	// The gateway adds its stored key only when this header is absent.
	expect(requests[0]?.headers.has("xi-api-key")).toBe(false);
	spy.mockResolvedValueOnce(new Response("unavailable", { status: 400 }));
	expect(await (await deliver(update(109, "/speak hello"))).text()).toContain("couldn't process");
	await deliver(update(110, "ping"));
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });
	expect(model.prompts).toHaveLength(1);
});

it("transcribes a long recording, also when it is an audio file", async () => {
	const { sent } = fakeMedia();
	const words = "word ".repeat(1500);
	fakeElevenLabs(`${words}the end`);
	const { message, ...body } = voice(190, 590);
	const { voice: audio, ...rest } = message;
	await deliver({ ...body, message: { ...rest, audio } });
	await vi.waitFor(() => expect(sent.join()).toContain("pong"), { timeout: 5000 });
	expect(model.prompts[0]).toContain("the end");
});

it("caps owner media attempts before any further provider calls", async () => {
	const { download } = fakeMedia();
	const { spy } = fakeElevenLabs();
	for (let id = 200; id < 220; id++) {
		await deliver(voice(id, 601));
	}
	expect(await (await deliver(voice(220))).text()).toContain("media limit");
	expect(download).not.toHaveBeenCalled();
	expect(spy).not.toHaveBeenCalled();
});

it("retries failed forwarding and suppresses only successful media deliveries", async () => {
	fakeMedia();
	const { spy } = fakeElevenLabs("retry me");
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
		expect(spy).toHaveBeenCalledTimes(3);
	});
});
