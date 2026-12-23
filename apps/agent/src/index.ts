import { getAgentByName } from "agents";
import { CLIENT_PATH, clientSocket } from "./client.ts";
import { EVENT_PATH, eventWebhook } from "./events.ts";
import { CLIENT_METADATA_PATH, clientMetadataDocument, MCP_CALLBACK_PATH } from "./mcp-oauth.ts";
import { mediaUpdate } from "./owner-media.ts";
import { hasWebhookSecret, ownerMessage, ownerPress, TELEGRAM_WEBHOOK_PATH } from "./telegram.ts";

export { ThinkMessengerStateAgent } from "@cloudflare/think/messengers";
export { Assistant } from "./assistant.ts";
export { Conversation } from "./conversation.ts";
export { Delegate } from "./delegate.ts";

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
			return Response.json({
				method: "answerCallbackQuery",
				callback_query_id: press.id,
				text: await assistant.ownerPress(press.data),
			});
		}
		const route = ownerMessage(update, env.TELEGRAM_OWNER_ID);
		if (!route) {
			// Telegram resends an update until it gets a 2xx response.
			return new Response(null, { status: 200 });
		}
		const assistant = await getAgentByName(ctx.exports.Assistant, route.session);
		try {
			if (route.command) {
				const reply = await assistant.ownerCommand(route.command, origin);
				const { text, buttons } =
					typeof reply === "string" ? { text: reply, buttons: undefined } : reply;
				return Response.json(
					{
						method: "sendMessage",
						chat_id: env.TELEGRAM_OWNER_ID,
						text,
						reply_markup: buttons ? { inline_keyboard: buttons } : undefined,
					},
					{ headers: { "cache-control": "no-store" } },
				);
			}
			await assistant.accept(route.message, route.urls);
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
