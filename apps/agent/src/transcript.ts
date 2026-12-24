import { tool } from "ai";
import { z } from "zod";
import {
	containsCredential,
	CREDENTIAL_BLOCKED,
	filterCredentialText,
} from "./credential-filter.ts";

const CONTEXT_CHARS = 300;
const MAX_RESULTS = 20;

type Row = {
	session_id: string;
	id: string;
	seq: number;
	role: string;
	content: string;
	content_chunks: number;
	created_at: number;
};
const COLUMNS = "session_id, id, seq, role, content, content_chunks, created_at";
const messageSchema = z.object({
	parts: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })),
});

/**
 * Searches the stored conversation. Compaction only adds a summary on top, so the original messages
 * are all there. The SDK's own search matches whole words, which misses a Korean word with a particle.
 */
export class Transcript {
	constructor(private sql: SqlStorage) {}

	private text(row: Row) {
		const content =
			row.content_chunks === 0
				? row.content
				: row.content +
					this.sql
						.exec<{ content: string }>(
							`SELECT content FROM cf_agents_session_message_chunks
							WHERE session_id = ? AND id = ? ORDER BY idx`,
							row.session_id,
							row.id,
						)
						.toArray()
						.map((chunk) => chunk.content)
						.join("");
		try {
			return messageSchema
				.parse(JSON.parse(content))
				.parts.flatMap(({ type, text }) => (type === "text" && text ? [text] : []))
				.join("\n");
		} catch {
			return "";
		}
	}

	private neighbor(row: Row, direction: "before" | "after") {
		const [found] = this.sql
			.exec<Row>(
				`SELECT ${COLUMNS} FROM cf_agents_session_messages
				WHERE session_id = ? AND seq ${direction === "before" ? "<" : ">"} ? AND type = 'message'
				ORDER BY seq ${direction === "before" ? "DESC" : "ASC"} LIMIT 1`,
				row.session_id,
				row.seq,
			)
			.toArray();
		if (!found) {
			return undefined;
		}
		const text = filterCredentialText(this.text(found)).slice(0, CONTEXT_CHARS).toWellFormed();
		return `${found.role}: ${text}`;
	}

	search(query: string, limit: number) {
		const wanted = query.toLowerCase();
		// The stored content is JSON. A message in chunks can hide the text from this first check.
		const escaped = JSON.stringify(wanted).slice(1, -1);
		// SQLite's lower() knows ASCII only, so such a query reads every message.
		const cased = /\P{ASCII}/u.test(wanted) && wanted !== wanted.toUpperCase();
		const results = [];
		for (const row of this.sql.exec<Row>(
			`SELECT ${COLUMNS} FROM cf_agents_session_messages
			WHERE type = 'message' AND role IN ('user', 'assistant')
				AND (? OR content_chunks > 0 OR instr(lower(content), ?) > 0)
			ORDER BY created_at DESC, seq DESC`,
			cased ? 1 : 0,
			escaped,
		)) {
			const text = this.text(row);
			const at = text.toLowerCase().indexOf(wanted);
			if (at < 0) {
				continue;
			}
			results.push({
				date: new Date(row.created_at).toISOString(),
				role: row.role,
				text: containsCredential(text)
					? CREDENTIAL_BLOCKED
					: text
							.slice(Math.max(0, at - CONTEXT_CHARS), at + wanted.length + CONTEXT_CHARS)
							.toWellFormed(),
				before: this.neighbor(row, "before"),
				after: this.neighbor(row, "after"),
			});
			if (results.length >= limit) {
				break;
			}
		}
		return results;
	}

	count() {
		return this.sql
			.exec<{ total: number }>(
				"SELECT COUNT(*) AS total FROM cf_agents_session_messages WHERE type = 'message'",
			)
			.one().total;
	}

	reviewRequest(session: string, reply: string, maxBytes: number) {
		const [row] = this.sql
			.exec<Row>(
				`SELECT request.* FROM cf_agents_session_messages AS answer
				JOIN cf_agents_session_messages AS request
					ON request.id = answer.parent_id AND request.session_id = answer.session_id
				WHERE answer.session_id = ? AND answer.id = ? AND answer.role = 'assistant'
					AND request.role = 'user' AND request.type = 'message' AND request.content_chunks = 0
					AND length(CAST(request.content AS BLOB)) <= ?`,
				session,
				reply,
				maxBytes,
			)
			.toArray();
		return row ? this.text(row).trim() : "";
	}

	learningText(session: string, maxBytes: number, permitted: (text: string) => boolean) {
		const selected: Array<string> = [];
		const encoder = new TextEncoder();
		let remaining = maxBytes;
		for (const row of this.sql.exec<Row>(
			`SELECT ${COLUMNS} FROM cf_agents_session_messages
			WHERE session_id = ? AND type = 'message' AND role = 'user'
				AND id NOT LIKE '%:input' AND content_chunks = 0
				AND length(CAST(content AS BLOB)) <= ?
			ORDER BY seq DESC LIMIT 24`,
			session,
			maxBytes * 2,
		)) {
			const text = this.text(row).trim();
			const size = encoder.encode(text).byteLength + 2;
			if (text && size <= remaining && permitted(text)) {
				selected.push(text);
				remaining -= size;
			}
		}
		return selected.reverse().join("\n\n");
	}

	/** The whole conversation as Markdown, including what a summary replaced. */
	markdown(timeZone: string) {
		const sections = [];
		for (const row of this.sql.exec<Row>(
			`SELECT ${COLUMNS} FROM cf_agents_session_messages
			WHERE type = 'message' AND role IN ('user', 'assistant') ORDER BY seq`,
		)) {
			const text = this.text(row);
			if (text) {
				const date = new Date(row.created_at).toLocaleString("sv-SE", { timeZone });
				sections.push(`## ${row.role}, ${date}\n\n${text}\n`);
			}
		}
		return sections.join("\n").toWellFormed();
	}

	tool() {
		return tool({
			description:
				"Find exact text in the whole conversation with the owner, including messages that a summary replaced. It matches parts of words and ignores case. Newest first.",
			inputSchema: z.object({
				query: z.string().trim().min(2).max(200),
				limit: z.number().int().min(1).max(MAX_RESULTS).default(5),
			}),
			execute: ({ query, limit }) => this.search(query, limit),
		});
	}
}
