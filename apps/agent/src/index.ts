import { getAgentByName } from "agents";
import { hasWebhookSecret, ownerMessage, TELEGRAM_WEBHOOK_PATH } from "./telegram.ts";

export { ThinkMessengerStateAgent } from "@cloudflare/think/messengers";
export { Assistant } from "./assistant.ts";

export default {
	async fetch(request, env, ctx) {
		if (request.method !== "POST" || new URL(request.url).pathname !== TELEGRAM_WEBHOOK_PATH) {
			return new Response(null, { status: 404 });
		}
		if (!(await hasWebhookSecret(request, env.TELEGRAM_WEBHOOK_SECRET))) {
			return new Response(null, { status: 401 });
		}
		const message = ownerMessage(await request.clone().json(), env.TELEGRAM_OWNER_ID);
		if (!message) {
			// Telegram resends an update until it gets a 2xx response.
			return new Response(null, { status: 200 });
		}
		const assistant = await getAgentByName(ctx.exports.Assistant, "main");
		const urls = (message.text ?? message.caption ?? "").match(/\bhttps?:\/\/[^\s<>"]+/giu);
		if (urls) {
			await assistant.allowUrls(urls);
		}
		return assistant.fetch(request);
	},
} satisfies ExportedHandler<Env>;
