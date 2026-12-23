import "../src/index.ts";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { checkStaging } from "../scripts/staging-check.mjs";
import { fakeTelegram, model, resetFakes } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));
resetFakes();
const sentSchema = z.object({ message: z.object({ text: z.string() }) });

function run(answer: (text: string) => void) {
	fakeTelegram();
	return checkStaging({
		origin: "https://agent.test",
		webhookSecret: "test-secret",
		backupSecret: "backup-secret",
		ownerId: "42",
		memory: true,
		timeoutMs: 5000,
		intervalMs: 100,
		log: () => {},
		request: (url: string, init: RequestInit) => {
			if (typeof init.body === "string") {
				answer(sentSchema.parse(JSON.parse(init.body)).message.text);
			}
			return exports.default.fetch(url, init);
		},
	});
}

/** What a working model does with each request. */
function work(text: string) {
	const word = /(?:file|reminder|memory)-[\da-f]{8}/u.exec(text)?.[0] ?? "";
	model.answer = `The word is ${word}`;
	if (word.startsWith("file")) {
		const path = "/workspace/staging.txt";
		model.toolCalls.push(
			{ toolName: "write", input: { path, content: word } },
			{ toolName: "read", input: { path } },
		);
	} else if (word.startsWith("reminder")) {
		model.toolCalls.push({
			toolName: "schedule_reminder",
			input: {
				when: new Date(Date.now() + 2000).toISOString(),
				text: word,
				mode: "message",
			},
		});
	} else {
		model.toolCalls.push(
			{ toolName: "second_brain__remember", input: { content: word } },
			{ toolName: "second_brain__recall", input: { query: word } },
		);
	}
}

it("passes for a working agent", async () => {
	await run(work);
});

it("fails when the agent answers without its tools", async () => {
	await expect(
		run((text) => {
			model.answer = text;
		}),
	).rejects.toThrow("Timed out: an answer that used a tool");
});

it("fails when reminders don't arrive", async () => {
	await expect(
		run((text) => {
			work(text);
			if (text.includes("reminder-")) {
				model.toolCalls.length = 0;
			}
		}),
	).rejects.toThrow("Timed out: a reminder");
});

it("fails when a memory tool fails", async () => {
	await expect(
		run((text) => {
			work(text);
			if (text.includes("memory-")) {
				model.toolCalls.shift();
				model.toolCalls.unshift({ toolName: "second_brain__remember", input: {} });
			}
		}),
	).rejects.toThrow("Timed out: a note saved and recalled");
});
