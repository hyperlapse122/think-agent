import { z } from "zod";
import commands from "./commands.json";
import type { Reply, Buttons } from "./telegram.ts";
import type { McpServers } from "./mcp.ts";
import type { Conversations } from "./conversations.ts";
import type { Skills } from "./skills.ts";
import type { Approvals } from "./approvals.ts";
import type { BrowserSessions } from "./browser.ts";
import type { Soul } from "./soul.ts";

const actionSchema = z.object({
	command: z.string(),
	page: z.number().optional(),
	confirm: z.boolean().optional(),
	version: z.string().optional(),
	ask: z.string().optional(),
});
type Action = z.infer<typeof actionSchema>;
type Choice = Action & { label: string };
const stale = "This menu has changed or expired. Open it again.";
const lifetime = 10 * 60_000;
function choice(label: string, command: string, options: Partial<Action> = {}): Choice {
	return { label, command, ...options };
}

export class Menus {
	constructor(
		private sql: SqlStorage,
		private host: {
			servers: McpServers;
			conversations: Conversations;
			skills: Skills;
			approvals: Approvals;
			browsers: BrowserSessions;
			soul: Soul;
			run: (command: string, origin: string, message?: string) => Promise<Reply>;
		},
	) {}
	setUp() {
		this.sql.exec(
			"CREATE TABLE IF NOT EXISTS owner_menus (id TEXT PRIMARY KEY, data TEXT NOT NULL, expires INTEGER NOT NULL)",
		);
	}
	private store(id: string, data: Array<Action>) {
		this.sql.exec("DELETE FROM owner_menus WHERE expires <= ?", Date.now());
		this.sql.exec(
			"INSERT OR REPLACE INTO owner_menus VALUES (?,?,?)",
			id,
			JSON.stringify(data),
			Date.now() + lifetime,
		);
	}
	private take(id: string, index: number) {
		const [row] = this.sql
			.exec<{ data: string }>(
				"DELETE FROM owner_menus WHERE id=? AND expires>? RETURNING data",
				id,
				Date.now(),
			)
			.toArray();
		return row ? z.array(actionSchema).parse(JSON.parse(row.data))[index] : undefined;
	}
	private render(reply: Reply, actions: Array<Choice>, current: Action, back?: string): Reply {
		const id = crypto.randomUUID();
		const list: Array<Action> = [];
		const buttons: Buttons = typeof reply === "string" ? [] : [...reply.buttons];
		const button = ({ label, ...action }: Choice) => ({
			text: label,
			callback_data: `menu:${id}:${list.push(action) - 1}`,
		});
		const page = current.page ?? 0;
		for (const item of actions.slice(page * 8, page * 8 + 8)) {
			buttons.push([button(item)]);
		}
		const nav = [];
		if (page) {
			nav.push(button({ ...current, label: "Previous", page: page - 1 }));
		}
		if ((page + 1) * 8 < actions.length) {
			nav.push(button({ ...current, label: "Next", page: page + 1 }));
		}
		if (back) {
			nav.push(button(choice("Back", back)));
		}
		if (nav.length) {
			buttons.push(nav);
		}
		if (!list.length) {
			return reply;
		}
		this.store(id, list);
		return { text: typeof reply === "string" ? reply : reply.text, buttons };
	}
	async input(
		text: string | undefined,
		origin: string,
		message: string,
	): Promise<Reply | undefined> {
		if (!text) {
			return;
		}
		const pending = this.take("prompt", 0);
		if (text === "/cancel") {
			return "Cancelled.";
		}
		if (
			/^\/(?:chat|chats)(?:\s|$)/u.test(text) ||
			commands.some(({ command }) => "/" + command === text.split(/\s+/u)[0])
		) {
			return this.open({ command: text }, origin, message);
		}
		if (!pending) {
			return;
		}
		if (/\s/u.test(text)) {
			return "Expected one value. Start again.";
		}
		if (pending.command === "/mcp add") {
			return this.open(
				{ command: pending.command + " " + text, ask: "Send the server URL." },
				origin,
			);
		}
		const command = pending.command + " " + text;
		const [, verb, name] = command.split(/\s+/u);
		if (command.startsWith("/mcp ") && verb === "add" && name) {
			const menu = this.host.servers.menu(name);
			if (menu.entry) {
				return this.open({ command, version: menu.version, confirm: true }, origin, message);
			}
		}
		return this.open({ command }, origin, message);
	}
	async press(data: string, origin: string): Promise<Reply | undefined> {
		const [, id, index] = data.split(":");
		const action = id && this.take(id, Number(index));
		if (!action) {
			return;
		}
		return this.open(action, origin, data);
	}
	private async open(action: Action, origin: string, message?: string): Promise<Reply> {
		const { command, version, ask, confirm } = action;
		const [verb, sub, name = "", ref] = command.split(/\s+/u);
		const { servers, skills, conversations, approvals, browsers, soul, run } = this.host;
		const root = verb ?? "/help";
		if (
			message?.startsWith("menu:") &&
			sub &&
			["/resume", "/reset", "/export"].includes(root) &&
			!conversations.has(sub)
		) {
			return "That conversation no longer exists. Send /resume.";
		}
		if (ask) {
			this.store("prompt", [action]);
			return this.render(
				ask + " Send /cancel to stop. Expires in 10 minutes.",
				[choice("Cancel", "/cancel")],
				action,
			);
		}
		if (command === "/cancel") {
			this.take("prompt", 0);
			return "Cancelled.";
		}
		if (version !== undefined) {
			const now =
				verb === "/browser"
					? String(browsers.grant()?.until)
					: verb === "/soul"
						? String((await soul.read()).etag)
						: servers.menu(name).version;
			if (version !== now) {
				return stale;
			}
		}
		if (confirm) {
			return this.render(
				"Confirm " + command + "?",
				[choice("Confirm", command, { version })],
				action,
				root,
			);
		}
		if (
			verb === "/mcp" &&
			(!sub || sub === "server" || sub === "tools" || sub === "skills") &&
			(!sub || name)
		) {
			const reply = sub === "server" ? undefined : await run(command, origin);
			const menu = servers.menu(name);
			const options = { version: menu.version };
			if (!sub) {
				return this.render(
					reply ?? "",
					[
						choice("Add server", "/mcp add", { ask: "Send the new server name." }),
						...menu.names.map((n) => choice(n, "/mcp server " + n)),
					],
					action,
					"/help",
				);
			}
			if (!menu.entry) {
				return stale;
			}
			const server = "/mcp server " + name;
			if (sub === "server") {
				const verbs = [
					"tools",
					"skills",
					menu.entry.disabled ? "enable" : "disable",
					"reconnect",
					"revert",
					"remove",
				];
				return this.render(
					name + "\n" + menu.entry.url,
					verbs.map((v) =>
						choice(v, `/mcp ${v} ${name}`, {
							...options,
							confirm: ["remove", "revert"].includes(v),
						}),
					),
					action,
					"/mcp",
				);
			}
			if (reply === undefined) {
				return stale;
			}
			if (sub === "tools") {
				const choices = menu.tools
					.filter((t) => t.name !== "*" && !/\s/u.test(t.name))
					.flatMap((t) =>
						["allow", "trust", "revoke"].map((v, i) =>
							choice(t.name + " · " + ["Ask", "Auto", "Off"][i], `/mcp ${v} ${name} ${t.name}`, {
								...options,
								confirm: v === "trust",
							}),
						),
					);
				choices.push(choice("Trust all", `/mcp trust ${name} *`, { ...options, confirm: true }));
				return this.render(reply, choices, action, server);
			}
			try {
				const items = await servers.skillMenu(name);
				const choices = items.flatMap((item) => {
					if (!ref) {
						return [choice(item.name, `/mcp skills ${name} ${item.uri}`, options)];
					}
					if (item.uri !== ref) {
						return [];
					}
					const enable = `/mcp use ${name} ${item.uri} ${item.code}`;
					return [
						...(item.fixed && typeof reply === "string" && reply.includes(enable)
							? [choice("Enable", enable, options)]
							: []),
						...(item.enabled ? [choice("Disable", `/mcp drop ${name} ${item.uri}`, options)] : []),
					];
				});
				return this.render(reply, choices, action, ref ? "/mcp skills " + name : server);
			} catch {
				return this.render(reply, [], action, server);
			}
		}
		const reply =
			!sub && (verb === "/export" || verb === "/reset")
				? "Choose a conversation for " + verb + "."
				: await run(command, origin, message);
		const choices: Array<Choice> = [];
		if (verb === "/mcp" && name && servers.menu(name).entry) {
			choices.push(choice("Manage " + name, "/mcp server " + name));
		} else if (verb === "/help") {
			choices.push(
				...commands
					.filter((c) => c.command !== "help")
					.map((c) => choice("/" + c.command, "/" + c.command)),
			);
		} else if (
			(verb === "/resume" && (!sub || !conversations.has(sub))) ||
			(!sub && (verb === "/reset" || verb === "/export"))
		) {
			choices.push(
				...conversations.choices().map((row) => choice(row.label, root + " " + row.name)),
			);
			if (verb === "/resume") {
				choices.push(
					choice("New", "/new"),
					choice("New with name", "/new", { ask: "Send a conversation name." }),
				);
			}
		} else if (verb === "/skills" && !sub) {
			const { pending, active } = skills.menu();
			choices.push(
				choice("Add skill", "/skills add", { ask: "Send the skill URL." }),
				...pending.map((p) => choice("Review " + p.draft.name, "/skills review " + p.id)),
				...active.map((p) => choice("Undo " + p.name, "/skills undo " + p.id, { confirm: true })),
			);
		} else if (verb === "/skills" && sub === "review") {
			choices.push(
				choice("Approve", "/skills approve " + name),
				choice("Reject", "/skills reject " + name),
			);
		} else if (verb === "/browser" && !sub && browsers.grant()) {
			choices.push(
				choice("Close session", "/browser close", { version: String(browsers.grant()?.until) }),
			);
		} else if (verb === "/soul" && !sub) {
			choices.push(
				choice("Undo", "/soul undo", { version: String((await soul.read()).etag), confirm: true }),
			);
		} else if (verb === "/approvals" && !sub) {
			for (const row of approvals.pending()) {
				choices.push(
					choice("Approve " + row.id, "/approvals approve " + row.id),
					choice("Reject " + row.id, "/approvals reject " + row.id),
				);
			}
		} else if (verb === "/deliveries" && !sub) {
			for (const row of this.sql.exec<{ id: number }>(
				"SELECT id FROM deliveries WHERE state IN ('failed','uncertain') ORDER BY id DESC",
			)) {
				choices.push(
					choice("Resend " + row.id, "/deliveries resend " + row.id, { confirm: true }),
					choice("Dismiss " + row.id, "/deliveries dismiss " + row.id, { confirm: true }),
				);
			}
		}
		return this.render(
			reply,
			choices,
			action,
			sub && ["/skills", "/mcp", "/approvals", "/deliveries", "/reset", "/export"].includes(root)
				? root
				: choices.length && root !== "/help"
					? "/help"
					: undefined,
		);
	}
}
