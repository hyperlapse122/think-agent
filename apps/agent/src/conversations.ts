import { MAIN } from "./chat.ts";
import type { Reply } from "./telegram.ts";

const MAX_CONVERSATIONS = 50;
const KEEP_ROUTES_MS = 24 * 60 * 60 * 1000;
const RESET_EXPIRES_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const NAME = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]{0,39}$/u;
const NAME_RULE = "A name is one word of up to 40 letters, digits, - or _.";

type Row = { name: string; title: string | null; opened: number; used: number };

function describeRow({ name, title, used }: Row) {
	return `${title ? title + " · " : ""}${name}, used ${new Date(used).toISOString().slice(0, 10)}`;
}

/** One conversation, wherever its messages are. */
interface Handle {
	size(): Promise<{ messages: number; turns: number }>;
	exportText(): string | Promise<string>;
	clearMessages(): Promise<void>;
}

/** Which conversations there are, and which one the owner is in. */
export class Conversations {
	constructor(
		private sql: SqlStorage,
		private host: {
			open: (name: string) => Promise<Handle>;
			/** Counts the approvals and delegated tasks that belong to the conversation. */
			unfinished: (name: string) => number;
			/** Ends that work. */
			dropWork: (name: string) => Promise<void>;
			reset: (name: string, clear: () => Promise<void>) => Promise<void>;
			erase: (name: string) => Promise<void>;
			sendFile: (name: string, text: string) => Promise<boolean>;
		},
	) {}

	setUp() {
		this.sql.exec(`CREATE TABLE IF NOT EXISTS conversations (
			name TEXT PRIMARY KEY,
			opened INTEGER NOT NULL,
			used INTEGER NOT NULL
		)`);
		if (
			!this.sql
				.exec("SELECT 1 FROM pragma_table_info('conversations') WHERE name = 'title'")
				.toArray().length
		) {
			this.sql.exec("ALTER TABLE conversations ADD COLUMN title TEXT");
		}
		this.sql.exec(
			"CREATE TABLE IF NOT EXISTS conversation_starts (message TEXT PRIMARY KEY, name TEXT NOT NULL)",
		);
		this.sql.exec(
			"INSERT OR IGNORE INTO conversations (name, opened, used) VALUES (?, 1, ?)",
			MAIN,
			Date.now(),
		);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS conversation_routes (
			message TEXT PRIMARY KEY,
			conversation TEXT NOT NULL,
			created INTEGER NOT NULL
		)`);
		// Holds the newest warning only. A button can't carry a name, which may be over 64 bytes.
		this.sql.exec(`CREATE TABLE IF NOT EXISTS conversation_resets (
			id TEXT PRIMARY KEY,
			conversation TEXT NOT NULL,
			created INTEGER NOT NULL
		)`);
	}

	/** The one that the owner opened last. */
	active() {
		return this.selection().name;
	}

	selection() {
		return this.sql
			.exec<Pick<Row, "name" | "opened">>(
				"SELECT name, opened FROM conversations ORDER BY opened DESC LIMIT 1",
			)
			.one();
	}

	has(name: string) {
		return this.sql.exec("SELECT 1 FROM conversations WHERE name = ?", name).toArray().length > 0;
	}

	names() {
		return this.rows().map(({ name }) => name);
	}

	private rows() {
		return this.sql.exec<Row>("SELECT * FROM conversations ORDER BY opened DESC").toArray();
	}

	touch(name: string) {
		this.sql.exec("UPDATE conversations SET used = ? WHERE name = ?", Date.now(), name);
	}

	/**
	 * Where a message belongs: the conversation that was open when it was first asked for. Think asks
	 * again when it recovers a reply after a restart, and the owner may be in another one by then.
	 */
	route(message: string | undefined) {
		if (message === undefined) {
			return this.active();
		}
		const now = Date.now();
		this.sql.exec("DELETE FROM conversation_routes WHERE created < ?", now - KEEP_ROUTES_MS);
		this.sql.exec(
			`INSERT OR IGNORE INTO conversation_routes (message, conversation, created) VALUES (?, ?, ?)`,
			message,
			this.active(),
			now,
		);
		return this.sql
			.exec<{ conversation: string }>(
				"SELECT conversation FROM conversation_routes WHERE message = ?",
				message,
			)
			.one().conversation;
	}

	replyTarget<Child>(message: string | undefined, agentClass: Child) {
		const name = this.route(message);
		return name === MAIN
			? ({ target: "self" } as const)
			: ({ target: "subagent", agentClass, name } as const);
	}

	title(message: string, text: string) {
		const title = text.replaceAll(/\s+/gu, " ").trim().slice(0, 40).toWellFormed();
		if (title) {
			this.sql.exec(
				"UPDATE conversations SET title = ? WHERE name = ? AND title = ''",
				title,
				this.route(message),
			);
		}
	}

	choices() {
		const active = this.active();
		return this.rows()
			.sort((a, b) => b.used - a.used)
			.map((row) => ({
				name: row.name,
				label: describeRow(row) + (row.name === active ? " (open)" : ""),
			}));
	}

	async ownerCommand(command: string, message?: string): Promise<Reply> {
		const [verb, given, extra, more] = command.trim().split(/\s+/u);
		const name = given?.normalize("NFC") ?? this.active();
		if (verb === "/chat" || verb === "/chats") {
			return "Use /new to start or /resume to open a conversation.";
		}
		if (verb === "/new") {
			if (message) {
				const [prior] = this.sql
					.exec<{ name: string }>("SELECT name FROM conversation_starts WHERE message=?", message)
					.toArray();
				if (prior) {
					return `Already started ${prior.name}. Use /resume.`;
				}
			}
			const key = given ? name : "chat-" + crypto.randomUUID().slice(0, 8);
			if (extra || !NAME.test(key)) {
				return NAME_RULE;
			}
			if (this.has(key)) {
				return `${key} already exists. Use /resume ${key}.`;
			}
			if (this.names().length >= MAX_CONVERSATIONS) {
				return "At most 50 conversations are allowed. Use /resume, then /reset to reuse one.";
			}
			if (message) {
				this.sql.exec("INSERT INTO conversation_starts VALUES (?,?)", message, key);
			}
			return this.open(key, !given);
		}
		if (verb === "/resume") {
			if (given && !extra && this.has(name)) {
				return this.open(name);
			}
			return (
				(given ? "No such conversation. " : "") +
				"Choose a conversation:\n" +
				this.choices()
					.map((row) => row.label)
					.join("\n")
			);
		}
		if (!this.has(name)) {
			return `There is no conversation ${name}. See /resume.`;
		}
		if (verb === "/export") {
			const text = await (await this.host.open(name)).exportText();
			if (!text) {
				return `${name} is empty.`;
			}
			return (await this.host.sendFile(name, text))
				? `Exported ${name}.`
				: "Telegram didn't take the file. Try again.";
		}
		if (extra === undefined) {
			return this.warnOfReset(name);
		}
		return extra === "confirm" && more === undefined ? this.reset(name) : "Use /reset NAME.";
	}

	private open(name: string, automatic = false) {
		const known = this.has(name);
		this.sql.exec(
			`INSERT INTO conversations (name, opened, used,title)
			VALUES (?, (SELECT MAX(opened) + 1 FROM conversations), ?,?)
			ON CONFLICT (name) DO UPDATE SET opened = excluded.opened,used=excluded.used`,
			name,
			Date.now(),
			automatic ? "" : null,
		);
		return known ? `You are in ${name}.` : `You are in ${name}, which is new.`;
	}

	private async warnOfReset(name: string): Promise<Reply> {
		const { messages, turns } = await (await this.host.open(name)).size();
		const work = turns + this.host.unfinished(name);
		const id = crypto.randomUUID();
		this.sql.exec("DELETE FROM conversation_resets");
		this.sql.exec(
			"INSERT INTO conversation_resets (id, conversation, created) VALUES (?, ?, ?)",
			id,
			name,
			Date.now(),
		);
		return {
			text: [
				`This deletes the ${messages} messages of ${name} for good.`,
				...(work > 0 ? [`It also drops unfinished work: ${work}.`] : []),
				"It also clears this conversation's task list.",
				"Saved goals and reports created from assistant proposals in this conversation are deleted.",
				"Files, notes, other reminders and reports, monitors and other conversations stay.",
				"The button works once, for 10 minutes.",
			].join(" "),
			buttons: [[{ text: `Reset ${name}`, callback_data: `reset:${id}` }]],
		};
	}

	/** Resets the conversation of the newest warning, after a press on its button. */
	async confirmReset(id: string) {
		const [offer] = this.sql
			.exec<{ conversation: string }>(
				"SELECT conversation FROM conversation_resets WHERE id = ? AND created > ?",
				id,
				Date.now() - RESET_EXPIRES_MS,
			)
			.toArray();
		return offer && this.has(offer.conversation)
			? this.reset(offer.conversation)
			: "This button no longer works. Send /reset again.";
	}

	private async reset(name: string) {
		// First, so that a second press can't delete what the owner writes after this.
		this.sql.exec("DELETE FROM conversation_resets");
		await this.host.reset(name, async () => {
			const chat = await this.host.open(name);
			await this.host.dropWork(name);
			await chat.clearMessages();
			// The turn that this stopped could still start work until now.
			await this.host.dropWork(name);
		});
		return `${name} is empty now.`;
	}

	/** Deletes the named conversations that nobody used for so many days, and resolves with them. */
	async expire(days: number) {
		const limit = Date.now() - days * DAY_MS;
		const isOld = (name: string) =>
			name !== MAIN &&
			name !== this.active() &&
			this.rows().some((row) => row.name === name && row.used <= limit);
		const deleted = [];
		for (const name of this.names().filter(isOld)) {
			try {
				const { turns } = await (await this.host.open(name)).size();
				// The owner may have opened it meanwhile.
				if (turns + this.host.unfinished(name) > 0 || !isOld(name)) {
					continue;
				}
				await this.host.erase(name);
				deleted.push(name);
				if (isOld(name)) {
					this.sql.exec("DELETE FROM conversations WHERE name = ?", name);
				}
			} catch {
				console.error("Conversation was not checked or deleted");
			}
		}
		return deleted;
	}
}
