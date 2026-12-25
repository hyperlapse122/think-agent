import type { MessengerDefinition } from "@cloudflare/think/messengers";
import { approvalChoice } from "./approvals.ts";
import { GOAL_COMMAND } from "./owner-goals.ts";
import { TELEGRAM_PROVIDER, telegramCommandPost } from "./telegram.ts";
import type { Buttons, Reply, TelegramCommandAdapter } from "./telegram.ts";

type Adapter = Pick<TelegramCommandAdapter, "openDM" | "postMessage" | typeof telegramCommandPost>;
type Messenger = Pick<MessengerDefinition, "provider" | "capabilities"> & { adapter: Adapter };
type FailedSend = Exclude<
	Awaited<ReturnType<NonNullable<Adapter[typeof telegramCommandPost]>>>,
	"sent"
>;

export async function routeCommandReply(
	messenger: Messenger,
	owner: string,
	{
		input,
		direct,
		ownerInput,
		failedReply,
	}: {
		input: string | undefined;
		direct: boolean;
		ownerInput: (direct: boolean) => Promise<Reply | undefined>;
		failedReply: (reply: Reply, outcome: FailedSend) => Promise<void>;
	},
) {
	if (messenger.provider !== TELEGRAM_PROVIDER) {
		throw new Error("The owner webhook requires the Telegram messenger");
	}
	const { capabilities } = messenger;
	const { adapter } = messenger;
	const postTelegram = adapter[telegramCommandPost];
	const [command, action] = input?.trim().split(/\s+/u) ?? [];
	const decision =
		(command === "/approvals" && approvalChoice(action)) ||
		(command === "/skills" && action === "approve") ||
		(command === "/mcp" && (action === "allow" || action === "trust"));
	const reply =
		decision && (!postTelegram || capabilities?.supportsActions !== true)
			? "This channel does not accept approval decisions in text."
			: await ownerInput(direct && !!postTelegram);
	if (reply === undefined) {
		return;
	}
	const text = typeof reply === "string" ? reply : reply.text;
	const transcript = typeof reply === "object" && reply.transcript === true;
	const buttons =
		capabilities?.supportsActions === true && typeof reply === "object" ? reply.buttons : undefined;
	const parts = commandParts(text, capabilities?.maxMessageLength);
	if (postTelegram) {
		for (const [index, part] of parts.entries()) {
			const outcome = await postTelegram(
				part,
				index === parts.length - 1 ? buttons : undefined,
				transcript,
			);
			if (outcome === "sent") {
				continue;
			}
			// Goal details and transcripts can become stale or private before a retry.
			if (!transcript && !GOAL_COMMAND.test(input ?? "")) {
				const remaining = parts.slice(index).join("");
				await failedReply(buttons ? { text: remaining, buttons } : remaining, outcome);
			}
			break;
		}
	} else {
		await postCommandParts(adapter, owner, parts, buttons);
	}
	return { text, buttons };
}

export function commandParts(text: string, limit?: number) {
	text = text.toWellFormed();
	if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
		throw new Error("Invalid messenger message length");
	}
	if (limit === undefined || text.length <= limit) {
		return [text];
	}
	const parts: Array<string> = [];
	for (let start = 0; start < text.length;) {
		let end = Math.min(start + limit, text.length);
		const newline = text.slice(start, end).lastIndexOf("\n");
		if (end < text.length && newline >= limit / 2) {
			end = start + newline + 1;
		}
		if (/[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) {
			// A one-character limit cannot carry a supplementary character.
			if (end === start + 1) {
				parts.push("\uFFFD");
				start += 2;
				continue;
			}
			end--;
		}
		parts.push(text.slice(start, end));
		start = end;
	}
	return parts;
}

export async function postCommandParts(
	adapter: Adapter,
	owner: string,
	parts: ReadonlyArray<string>,
	buttons?: Buttons,
) {
	try {
		const thread = await adapter.openDM?.(owner);
		if (!thread) {
			throw new Error("Missing owner DM");
		}
		for (const [index, text] of parts.entries()) {
			if (index === parts.length - 1 && buttons?.length) {
				await adapter.postMessage(thread, {
					card: {
						type: "card",
						children: [
							{ type: "text", content: text, style: "plain" },
							...buttons.map((row) => ({
								type: "actions" as const,
								children: row.map(({ text, callback_data }) => ({
									type: "button" as const,
									id: callback_data,
									label: text,
								})),
							})),
						],
					},
					fallbackText: text,
				});
			} else {
				await adapter.postMessage(thread, { raw: text });
			}
		}
	} catch {
		// A post could have arrived. Acknowledge the webhook without replaying it.
		console.error("Command reply delivery failed");
	}
}
