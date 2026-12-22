import { getAgentByName } from "agents";
import { mediaUpdate } from "./owner-media.ts";
import { hasWebhookSecret, ownerMessage, TELEGRAM_WEBHOOK_PATH } from "./telegram.ts";

export { ThinkMessengerStateAgent } from "@cloudflare/think/messengers";
export { Assistant } from "./assistant.ts";

export default {
	async fetch(request, env, ctx) {
		if (request.method === "GET" && new URL(request.url).pathname === "/healthz") {
			return Response.json(
				{ release: env.RELEASE_SHA },
				{ headers: { "cache-control": "no-store" } },
			);
		}
		if (request.method !== "POST" || new URL(request.url).pathname !== TELEGRAM_WEBHOOK_PATH) {
			return new Response(null, { status: 404 });
		}
		if (!(await hasWebhookSecret(request, env.TELEGRAM_WEBHOOK_SECRET))) {
			return new Response(null, { status: 401 });
		}
		const update: unknown = await request.clone().json();
		const route = ownerMessage(update, env.TELEGRAM_OWNER_ID);
		if (!route) {
			// Telegram resends an update until it gets a 2xx response.
			return new Response(null, { status: 200 });
		}
		const assistant = await getAgentByName(ctx.exports.Assistant, route.session);
		if (route.command) {
			const text = await assistant.manageSkills(route.command);
			return Response.json({ method: "sendMessage", chat_id: env.TELEGRAM_OWNER_ID, text });
		}
		if (route.urls.length) {
			await assistant.allowUrls(route.urls);
		}
		const media = env.TELEGRAM_OWNER_MEDIA === "true" && mediaUpdate(update);
		if (media) {
			return assistant.handleOwnerMedia(media, request);
		}
		return assistant.fetch(request);
	},
} satisfies ExportedHandler<Env>;
