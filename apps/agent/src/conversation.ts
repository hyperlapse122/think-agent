import { getWorkspace } from "@cloudflare/computer";
import { jsonSchema, tool } from "ai";
import type { ToolSet, UIMessage } from "ai";
import { Assistant } from "./assistant.ts";
import { exportBackup, restoreArchive } from "./backup.ts";
import { BrowserSessions } from "./browser.ts";
import { Chat, finalText } from "./chat.ts";
import type { Blocks, SharedTools } from "./chat.ts";
import { UrlGrants, webTools } from "./web.ts";

/** A named conversation, in a facet of the Assistant. It owns its messages, and nothing shared. */
export class Conversation extends Chat {
	private shared: SharedTools | undefined;

	get conversation() {
		return this.name;
	}

	override workspace = getWorkspace(() => this.hub());

	protected hub() {
		return this.parentAgent(Assistant);
	}

	protected block(label: keyof Blocks) {
		return this.shared?.blocks[label] ?? "";
	}

	// @ts-expect-error -- Think awaits getTools(), but types it as synchronous.
	override async getTools(): Promise<ToolSet> {
		this.shared = await (await this.hub()).sharedTools();
		// A function can't cross to this object, and these mark what they return as untrusted.
		const local: ToolSet = {
			...webTools(this.env, new UrlGrants(this.ctx.storage.sql)),
			browser: new BrowserSessions(this.ctx.storage.kv, this.env).tool(
				this.conversation,
				() => false,
			),
		};
		return {
			...Object.fromEntries(
				this.shared.tools.map(({ name, description, inputSchema }) => [
					name,
					tool({
						description,
						inputSchema: jsonSchema(inputSchema),
						toModelOutput: local[name]?.toModelOutput,
						execute: (input, { toolCallId, abortSignal }) =>
							this.callShared(name, input, toolCallId, abortSignal),
					}),
				]),
			),
			search_conversation: this.transcript.tool(),
		};
	}

	/** Think's own version gives each call a new ID, so a call repeated after a restart answers twice. */
	override async chatWithMessengerContext(
		...[input, callback, context]: Parameters<Chat["chatWithMessengerContext"]>
	) {
		const { messengerId, thread, message } = context;
		const operationId = `messenger:${messengerId}:message:${thread.id}:${message?.id ?? crypto.randomUUID()}`;
		const given: UIMessage =
			typeof input === "string"
				? { id: operationId, role: "user", parts: [{ type: "text", text: input }] }
				: { ...input, id: operationId };
		const session = this.harness.session();
		let said = false;
		const { status } = await session.chat(
			[given],
			{
				onStart: () => callback.onStart({ requestId: operationId }),
				onEvent: (json) => {
					said ||= json.includes('"type":"text-delta"');
					return callback.onEvent(json);
				},
				onInterrupted: () => callback.onInterrupted?.({ deliversRecoveredReply: true }),
				// Called below, once a missing answer is sent.
				onDone: () => {},
				// After a stop, Think apologizes for an empty reply that ends without an error, and for a
				// begun one that ends with an error.
				onError: (error) =>
					said && (error === "aborted" || error === "withdrawn")
						? undefined
						: callback.onError(error),
			},
			{ operationId },
		);
		if (status !== "done") {
			return;
		}
		if (!said) {
			// The turn ended before this call joined it.
			const answer = (await session.branches(operationId)).at(-1);
			const delta = answer ? finalText(answer) : "";
			await callback.onEvent(JSON.stringify({ type: "text-delta", id: operationId, delta }));
		}
		await callback.onDone();
	}

	private async callShared(name: string, input: unknown, id: string, signal?: AbortSignal) {
		const run = this.currentRun();
		const hub = await this.hub();
		signal?.throwIfAborted();
		const result = await hub.callSharedTool(
			{ id, conversation: this.conversation, run, name, input },
			signal,
		);
		const value: unknown = JSON.parse(result);
		return value;
	}

	archive() {
		return exportBackup(this.ctx.storage, {}, []);
	}

	restoreArchive(body: ReadableStream<Uint8Array>) {
		return restoreArchive(this.ctx.storage, body);
	}
}
