import { getAgentByName } from "agents";
import { CLIENT_PATH, clientSocket } from "./client.ts";
import { COMMAND_ROUTING_SMOKE } from "./command-routing-smoke.ts";
import { DELIVERY_SAFETY_SMOKE } from "./delivery-safety-smoke.ts";
import { EVENT_PATH, eventWebhook } from "./events.ts";
import { FALLBACK_CANARY_PATH, fallbackCanaryCheck } from "./fallback-canary.ts";
import { MCP_GRANT_SMOKE } from "./mcp-grant-smoke.ts";
import { CLIENT_METADATA_PATH, clientMetadataDocument, MCP_CALLBACK_PATH } from "./mcp-oauth.ts";
import { mediaUpdate } from "./owner-media.ts";
import { REPORT_PROPOSAL_SMOKE } from "./report-proposal-smoke.ts";
import { SMOKE_PATH, smokeCheck } from "./smoke.ts";
import {
	sendMessage,
	hasWebhookSecret,
	ownerMessage,
	ownerPress,
	TELEGRAM_WEBHOOK_PATH,
} from "./telegram.ts";

export { ThinkMessengerStateAgent } from "@cloudflare/think/messengers";
export { ApprovalSmoke, ApprovalSmokeFacet } from "./approval-smoke.ts";
export { Assistant } from "./assistant.ts";
export { CheckpointSmoke } from "./checkpoint-smoke.ts";
export { ModelSmoke } from "./model-smoke.ts";
export { EventSmoke } from "./event-smoke.ts";
export { ConversationSmoke, ConversationSmokeFacet } from "./conversation-smoke.ts";
export { Conversation } from "./conversation.ts";
export { Delegate } from "./delegate.ts";
export { FallbackCanary } from "./fallback-canary.ts";
export { ReportProposalSmokeFacet } from "./report-proposal-smoke.ts";
export { SkillSmoke } from "./skill-smoke.ts";
export { TranscriptSmoke } from "./transcript-smoke.ts";

export default {
	async fetch(request, env, ctx) {
		const { pathname, origin } = new URL(request.url);
		if (pathname === CLIENT_PATH) {
			return clientSocket(request, env.OWNER_CLIENT_SECRET, async (upgrade) =>
				(await getAgentByName(ctx.exports.Assistant, "main")).fetch(upgrade),
			);
		}
		if (pathname === EVENT_PATH) {
			return eventWebhook(request, env.OWNER_EVENT_SECRET, async (event) => {
				const assistant = await getAgentByName(ctx.exports.Assistant, "main");
				return assistant.enqueueOwnerEvent(event);
			});
		}
		if (pathname === FALLBACK_CANARY_PATH) {
			return fallbackCanaryCheck(request, env, (release) =>
				ctx.exports.FallbackCanary.getByName("fallback-canary").run(release),
			);
		}
		if ((request.method === "POST" || request.method === "GET") && pathname === SMOKE_PATH) {
			const models = () => ctx.exports.ModelSmoke.getByName("models-smoke");
			const events = () => ctx.exports.EventSmoke.getByName("events-smoke");
			const checkpoints = () => ctx.exports.CheckpointSmoke.getByName("checkpoints-smoke");
			const skills = () => ctx.exports.SkillSmoke.getByName("skills-smoke");
			const transcript = () => ctx.exports.TranscriptSmoke.getByName("transcript-smoke");
			const approvalName = "approval-smoke";
			const conversationName = "conversations-smoke";
			const commandRouting = () => ctx.exports.ConversationSmoke.getByName(COMMAND_ROUTING_SMOKE);
			const deliverySafety = () => ctx.exports.ConversationSmoke.getByName(DELIVERY_SAFETY_SMOKE);
			const reportProposal = () => ctx.exports.ConversationSmoke.getByName(REPORT_PROPOSAL_SMOKE);
			return smokeCheck(request, env, {
				releases: () =>
					Promise.all([
						events().smokeRelease(),
						deliverySafety().smokeRelease(),
						commandRouting().smokeRelease(),
						reportProposal().smokeRelease(),
						models().smokeRelease(),
						checkpoints().smokeRelease(),
						skills().smokeRelease(),
						transcript().smokeRelease(),
						ctx.exports.ApprovalSmoke.getByName(approvalName).smokeRelease(),
						ctx.exports.ApprovalSmoke.getByName(MCP_GRANT_SMOKE).smokeRelease(),
						ctx.exports.ConversationSmoke.getByName(conversationName).smokeRelease(),
					]),
				"report-proposal": (release) => reportProposal().runReportProposal(release),
				"command-routing": (release) => commandRouting().runCommandRouting(release),
				"delivery-safety": (release) => deliverySafety().runDeliverySafety(release),
				models: (release) => models().run(release),
				events: (release) => events().run(release, true),
				approvals: async (release) =>
					(await getAgentByName(ctx.exports.ApprovalSmoke, approvalName)).run(release, true),
				"mcp-grants": async (release) => {
					const fixture = await getAgentByName(ctx.exports.ApprovalSmoke, MCP_GRANT_SMOKE);
					return (await fixture.run(release)) === true;
				},
				checkpoints: (release) => checkpoints().run(release, true),
				skills: (release) => skills().run(release),
				goals: (release) =>
					ctx.exports.ConversationSmoke.getByName(conversationName).runGoals(release),
				"monitor-history": (release) =>
					ctx.exports.ConversationSmoke.getByName("monitor-history-smoke").runMonitorHistory(
						release,
					),
				webPolicy: (release) =>
					ctx.exports.ConversationSmoke.getByName(conversationName).runWebPolicy(release),
				textAttachments: (release) => skills().textAttachments(release),
				transcript: (release) => transcript().check(release),
				conversations: async (release) =>
					(await getAgentByName(ctx.exports.ConversationSmoke, conversationName)).run(release),
			});
		}
		if (request.method === "GET" && pathname === "/healthz") {
			return Response.json(
				{ release: env.RELEASE_SHA },
				{ headers: { "cache-control": "no-store" } },
			);
		}
		if (request.method === "GET" && pathname === CLIENT_METADATA_PATH) {
			return Response.json(clientMetadataDocument(origin), {
				headers: { "cache-control": "public, max-age=3600" },
			});
		}
		if (request.method === "GET" && pathname === MCP_CALLBACK_PATH) {
			// The SDK checks the sign-in state that it put in the link. Without the caller's headers, this
			// can't open a WebSocket, which would control the agent.
			return (await getAgentByName(ctx.exports.Assistant, "main")).fetch(new Request(request.url));
		}
		if (request.method !== "POST" || pathname !== TELEGRAM_WEBHOOK_PATH) {
			return new Response(null, { status: 404 });
		}
		if (!(await hasWebhookSecret(request, env.TELEGRAM_WEBHOOK_SECRET))) {
			return new Response(null, { status: 401 });
		}
		const update: unknown = await request.clone().json();
		const press = ownerPress(update, env.TELEGRAM_OWNER_ID);
		if (press) {
			const assistant = await getAgentByName(ctx.exports.Assistant, "main");
			const menu = press.data.startsWith("menu:");
			const result = menu
				? await assistant.menuPress(press.data, origin, press.updateId)
				: await assistant.ownerPress(press.data, press.updateId);
			const text = typeof result === "string" ? result : result?.text;
			const keepMessage = typeof result === "object" && "keepMessage" in result;
			if (result && press.messageId && !keepMessage && (menu || !text?.includes("no longer"))) {
				const outcome = await sendMessage(env, text ?? "", {
					messageId: press.messageId,
					kind: "command",
					buttons: typeof result === "string" ? [] : result.buttons,
					disablePreview: true,
				});
				if (outcome !== "sent") {
					await assistant.failedReply(press.id, result, outcome);
				}
			}
			return Response.json({
				method: "answerCallbackQuery",
				callback_query_id: press.id,
				text: text?.slice(0, 180).toWellFormed() ?? "This button has expired.",
			});
		}
		const route = ownerMessage(update, env.TELEGRAM_OWNER_ID);
		if (!route) {
			// Telegram resends an update until it gets a 2xx response.
			return new Response(null, { status: 200 });
		}
		const assistant = await getAgentByName(ctx.exports.Assistant, route.session);
		try {
			const reply = await assistant.replyToOwnerInput(
				route.input,
				origin,
				route.message,
				route.capabilityInput !== undefined,
				route.telegram,
			);
			if (reply !== undefined) {
				const { text, buttons } = reply;
				return Response.json(
					{
						chat_id: env.TELEGRAM_OWNER_ID,
						text,
						reply_markup: buttons ? { inline_keyboard: buttons } : undefined,
					},
					{ headers: { "cache-control": "no-store" } },
				);
			}
			await assistant.accept(route.message, route.urls, route.capabilityInput);
			const media = env.TELEGRAM_OWNER_MEDIA === "true" && mediaUpdate(update);
			return media
				? await assistant.handleOwnerMedia(media, request)
				: await assistant.fetch(request);
		} catch {
			console.error("Telegram webhook failed");
			return new Response(null, { status: 500 });
		}
	},
} satisfies ExportedHandler<Env>;
