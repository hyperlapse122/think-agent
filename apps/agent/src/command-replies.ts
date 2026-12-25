import type { MessengerDefinition } from "@cloudflare/think/messengers";
import type { Buttons } from "./telegram.ts";

type Adapter = MessengerDefinition["adapter"];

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
