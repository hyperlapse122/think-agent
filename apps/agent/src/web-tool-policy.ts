const contexts = ["chat", "report", "delegate"] as const;
export type WebContext = (typeof contexts)[number];
export type ChatWebContext = Exclude<WebContext, "delegate"> | "background";
type Setting = { disabled: boolean; messageId: number };

export const WEB_TOOLS_DISABLED = "Web search and fetch are disabled for this context.";

export function isWebTool(name: string) {
	return name === "web_search" || name === "web_fetch";
}

export function webToolVisible(name: string, enabled: boolean) {
	return enabled || !isWebTool(name);
}

function settingKey(context: WebContext) {
	return `web-tools:${context}`;
}

export class WebToolPolicy {
	constructor(private kv: SyncKvStorage) {}

	enabled(context: WebContext) {
		return !this.kv.get<Setting>(settingKey(context))?.disabled;
	}

	command(text: string, messageId: number) {
		const [, action, target, extra] = text.trim().split(/\s+/u);
		const usage =
			"Use /web_tools disable CONTEXT or /web_tools restore CONTEXT. Choose chat, report, or delegate.";
		const status = (context: WebContext) =>
			`${context} — ${this.enabled(context) ? "default" : "disabled"}`;
		if (!action) {
			return ["Web search and fetch", ...contexts.map(status), "", usage].join("\n");
		}
		const context = contexts.find((name) => name === target);
		if (!context || extra || (action !== "disable" && action !== "restore")) {
			return usage;
		}
		const key = settingKey(context);
		const previous = this.kv.get<Setting>(key);
		if (previous && messageId <= previous.messageId) {
			return `This request was already handled or expired. Current setting: ${status(context)}.`;
		}
		this.kv.put(key, { disabled: action === "disable", messageId });
		return status(context);
	}
}
