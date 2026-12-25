import { Approvals } from "./approvals.ts";
import { routeCommandReply } from "./command-replies.ts";
import type { Outgoing } from "./deliveries.ts";
import { ownerMessage, TELEGRAM_PROVIDER } from "./telegram.ts";

export const COMMAND_ROUTING_SMOKE = "command-routing-smoke";

const owner = 741;
const ownerId = String(owner);
const thread = "fixture:owner";
const limit = 24;
const action = "Synthetic tag 🧪 with several ordered reply parts";

export function clearCommandRoutingFixture({ sql }: DurableObjectStorage) {
	sql.exec("DROP TABLE IF EXISTS approvals; DROP TABLE IF EXISTS mcp_approval_grants");
}

export async function exerciseCommandRouting(storage: DurableObjectStorage) {
	let unexpectedCalls = 0;
	const unexpected = async () => {
		unexpectedCalls++;
		throw new Error("Unexpected command fixture callback");
	};
	let notice: Outgoing | undefined;
	const approvals = new Approvals(
		storage,
		ownerId,
		async (_, outgoing) => {
			notice = outgoing;
			return true;
		},
		unexpected,
		unexpected,
	);
	approvals.setUp();
	await approvals.ask(
		"fixture",
		[
			{
				executionId: "command-routing",
				run: "fixture-run",
				action,
				summary: "Synthetic pending approval",
				input: "{}",
			},
		],
		() => true,
	);
	const [pending] = approvals.pending();
	const buttons = notice?.buttons;
	if (!pending || !buttons?.length) {
		return false;
	}

	const route = async (text: string, messageId: number, failAt?: number) => {
		const input = ownerMessage(
			{
				message: {
					message_id: messageId,
					text,
					from: { id: owner },
					chat: { id: owner, type: "private" },
				},
			},
			ownerId,
		);
		if (!input || input.capabilityInput !== text) {
			throw new Error("Synthetic owner was not admitted");
		}
		const opened: Array<string> = [];
		const attempted: Array<string> = [];
		const delivered: Array<string> = [];
		const reply = await routeCommandReply(
			{
				provider: TELEGRAM_PROVIDER,
				capabilities: { maxMessageLength: limit, supportsActions: false },
				adapter: {
					async openDM(recipient) {
						opened.push(recipient);
						return thread;
					},
					async postMessage(target, part) {
						if (
							target !== thread ||
							attempted.length !== delivered.length ||
							!part ||
							typeof part !== "object" ||
							!("raw" in part) ||
							Object.keys(part).length !== 1 ||
							typeof part.raw !== "string" ||
							part.raw.length === 0 ||
							part.raw.length > limit ||
							!part.raw.isWellFormed()
						) {
							return unexpected();
						}
						attempted.push(part.raw);
						await Promise.resolve();
						if (attempted.length === failAt) {
							throw new Error("Synthetic adapter rejection");
						}
						delivered.push(part.raw);
						return { id: String(delivered.length), threadId: target, raw: null };
					},
				},
			},
			ownerId,
			{
				input: input.input,
				direct: input.capabilityInput !== undefined,
				async ownerInput(direct) {
					if (direct) {
						return unexpected();
					}
					const text = await approvals.ownerCommand(input.input ?? "");
					return { text, buttons };
				},
				failedReply: unexpected,
			},
		);
		return { reply, opened, attempted, delivered };
	};

	const expected = `${pending.id} ${action}`;
	const queue = await route("/approvals", 1);
	const decision = await route(`/approvals approve ${pending.id}`, 2);
	const failed = await route("/approvals", 3, 2);
	const denial = "This channel does not accept approval decisions in text.";

	return (
		queue.reply?.text === expected &&
		queue.reply.buttons === undefined &&
		queue.opened.length === 1 &&
		queue.opened[0] === ownerId &&
		queue.delivered.length >= 3 &&
		queue.delivered.length === queue.attempted.length &&
		queue.delivered.join("") === expected &&
		decision.reply?.text === denial &&
		decision.reply.buttons === undefined &&
		decision.opened.length === 1 &&
		decision.opened[0] === ownerId &&
		decision.attempted.length === decision.delivered.length &&
		decision.delivered.join("") === denial &&
		failed.reply?.text === expected &&
		failed.reply.buttons === undefined &&
		failed.opened.length === 1 &&
		failed.opened[0] === ownerId &&
		failed.delivered.length === 1 &&
		failed.attempted.length === 2 &&
		failed.attempted[0] === queue.attempted[0] &&
		failed.attempted[1] === queue.attempted[1] &&
		approvals.pending().some(({ id }) => id === pending.id) &&
		unexpectedCalls === 0
	);
}
