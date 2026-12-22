import { getAgentByName } from "agents";

export { ThinkMessengerStateAgent } from "@cloudflare/think/messengers";
export { Assistant } from "./assistant.ts";

/** Ends each poll just before the next cron tick, so two never overlap. */
const POLL_WINDOW_MS = 55_000;

export default {
	async scheduled(controller, _env, ctx) {
		const assistant = await getAgentByName(ctx.exports.Assistant, "main");
		await assistant.pollTelegram(controller.scheduledTime + POLL_WINDOW_MS);
	},
} satisfies ExportedHandler<Env>;
