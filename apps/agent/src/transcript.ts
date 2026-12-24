import { tool } from "ai";
import { z } from "zod";
import {
	containsCredential,
	CREDENTIAL_BLOCKED,
	filterCredentialText,
} from "./credential-filter.ts";

const CONTEXT_CHARS = 300;
const MAX_RESULTS = 20;
const OWNER_SCAN_ROWS = 200;
const OWNER_MAX_ROW_BYTES = 64 * 1024;
const PAGE_ROWS = 2;
export const OWNER_SEARCH_HITS = 8;
export const OWNER_SEARCH_MAX_PAGE = 9;
const OWNER_NEIGHBOR_ROWS = 40;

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
const OWNER_COLUMNS = `session_id, id, seq, role, content_chunks, created_at,
	CASE WHEN content_chunks = 0 AND octet_length(content) <= ${OWNER_MAX_ROW_BYTES}
		THEN content ELSE '' END AS content`;
const OWNER_MESSAGES = `type = 'message' AND role IN ('user', 'assistant')
	AND (role != 'user' OR substr(id, -6) != ':input') AND substr(id, 1, 11) != 'compaction_'`;
const messageSchema = z.object({
	parts: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })),
});

function excerpt(text: string, match = 0, length = 0) {
	const start = Math.max(0, match - 60);
	const end =
		start + (length ? Math.min(CONTEXT_CHARS, Math.max(220, length + 60)) : CONTEXT_CHARS);
	const body = text
		.slice(start, end)
		.toWellFormed()
		.replaceAll(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ")
		.trim();
	return (start > 0 ? "…" : "") + body + (end < text.length ? "…" : "");
}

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

	ownerSearch(session: string, query: string, blocked: (text: string) => boolean) {
		const wanted = query.toLowerCase();
		const hits = [];
		for (const row of this.sql.exec<Row>(
			`SELECT * FROM (
				SELECT ${OWNER_COLUMNS}, type FROM cf_agents_session_messages
				WHERE session_id = ? ORDER BY seq DESC LIMIT ?
			) WHERE ${OWNER_MESSAGES} ORDER BY seq DESC`,
			session,
			OWNER_SCAN_ROWS,
		)) {
			const text = row.content ? this.text(row) : "";
			const at = text.toLowerCase().indexOf(wanted);
			if (at >= 0 && !blocked(text)) {
				hits.push({
					id: row.id,
					seq: row.seq,
					at,
					time: row.created_at,
					role: row.role,
					text: excerpt(text, at, wanted.length),
				});
			}
		}
		return hits.sort((a, b) => b.time - a.time || b.seq - a.seq).slice(0, OWNER_SEARCH_HITS);
	}

	ownerWindow(
		session: string,
		id: string,
		seq: number,
		at: number,
		page: number,
		blocked: (text: string) => boolean,
	) {
		const [anchor] = this.sql
			.exec<Row>(
				`SELECT ${OWNER_COLUMNS} FROM cf_agents_session_messages
				WHERE session_id = ? AND id = ? AND seq = ? AND ${OWNER_MESSAGES}`,
				session,
				id,
				seq,
			)
			.toArray();
		if (!anchor || !anchor.content) {
			return;
		}
		const read = (row: Row) => {
			const text = row.content ? this.text(row) : "";
			const match = row.id === anchor.id;
			return {
				role: row.role,
				match,
				text: blocked(text) ? CREDENTIAL_BLOCKED : excerpt(text, match ? at : 0, match ? 1 : 0),
			};
		};
		const neighbors = (before: boolean) => {
			const offset = Math.abs(page) * PAGE_ROWS;
			const rows = [];
			const order = before ? "DESC" : "ASC";
			for (const row of this.sql.exec<Row>(
				`SELECT * FROM (
					SELECT ${OWNER_COLUMNS}, type FROM cf_agents_session_messages
					WHERE session_id = ? AND seq ${before ? "<" : ">"} ?
					ORDER BY seq ${order} LIMIT ?
				) WHERE ${OWNER_MESSAGES} ORDER BY seq ${order}`,
				session,
				seq,
				OWNER_NEIGHBOR_ROWS,
			)) {
				const message = read(row);
				if (message.text) {
					rows.push(message);
				}
				if (rows.length > offset + PAGE_ROWS) {
					break;
				}
			}
			return rows.slice(offset);
		};
		const before = page <= 0 ? neighbors(true) : [];
		const after = page >= 0 ? neighbors(false) : [];
		return {
			rows: [
				...before.slice(0, PAGE_ROWS).reverse(),
				...(page === 0 ? [read(anchor)] : []),
				...after.slice(0, PAGE_ROWS),
			].filter(({ text }) => text),
			older: page > 0 || (page > -OWNER_SEARCH_MAX_PAGE && before.length > PAGE_ROWS),
			newer: page < 0 || (page < OWNER_SEARCH_MAX_PAGE && after.length > PAGE_ROWS),
		};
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
