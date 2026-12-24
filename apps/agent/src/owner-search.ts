import type { Chat } from "./chat.ts";
import type { Reply } from "./telegram.ts";
import { OWNER_SEARCH_HITS } from "./transcript.ts";

const MAX_CHATS = 12;
const PARALLEL_CHATS = 3;
const EXPIRES_MS = 10 * 60 * 1000;
const USE_SEARCH = "Use /search followed by 2–200 characters, or /search --in NAME TEXT.";
const EXPIRED = "This search has expired. Send /search again.";
const UNAVAILABLE = "This result is no longer available. Send /search again.";

type Reference = { name: string; epoch: string; id: string; seq: number; at: number };
type Search = { id: string; messageId: number; until: number; hits: Array<Reference> };
type Reader = Pick<Chat, "findOwnerMessages" | "readOwnerMessages">;

function speaker(role: string) {
	return role === "user" ? "You" : "Assistant";
}

export class OwnerSearch {
	constructor(
		private kv: DurableObjectStorage["kv"],
		private ownerId: string,
		private host: {
			names: () => Array<string>;
			has: (name: string) => boolean;
			epoch: (name: string) => string | undefined;
			find: (name: string, query: string) => Promise<ReturnType<Reader["findOwnerMessages"]>>;
			view: (
				name: string,
				...position: Parameters<Reader["readOwnerMessages"]>
			) => Promise<ReturnType<Reader["readOwnerMessages"]>>;
			displayName: (name: string) => string;
		},
	) {}

	private get key() {
		return `owner-transcript-search:${this.ownerId}`;
	}

	async find(input: string, messageId: number): Promise<Reply> {
		const scoped = /^--in(?:\s|$)/u.test(input);
		const scope = scoped ? /^--in\s+(\S+)\s+([\s\S]+)$/u.exec(input) : null;
		const query = (scoped ? scope?.[2] : input)?.trim();
		if (!query || query.length < 2 || query.length > 200) {
			return USE_SEARCH;
		}
		const name = scope?.[1]?.normalize("NFC");
		if (name && !this.host.has(name)) {
			return "No conversation with that name. See /resume.";
		}
		if (messageId <= (this.kv.get<Search>(this.key)?.messageId ?? 0)) {
			return "This search request was already handled or expired. Send /search again.";
		}
		const existing = this.host.names();
		const names = name ? existing.filter((item) => item === name) : existing.slice(0, MAX_CHATS);
		const id = crypto.randomUUID().slice(-12);
		const search: Search = { id, messageId, until: Date.now() + EXPIRES_MS, hits: [] };
		this.kv.put(this.key, search);

		const outcomes = [];
		for (let offset = 0; offset < names.length; offset += PARALLEL_CHATS) {
			outcomes.push(
				...(await Promise.allSettled(
					names.slice(offset, offset + PARALLEL_CHATS).map(async (name) => {
						const epoch = this.host.epoch(name);
						if (epoch === undefined) {
							throw new Error("Conversation unavailable");
						}
						const hits = await this.host.find(name, query);
						return { name, epoch, hits };
					}),
				)),
			);
			if (!this.current(id)) {
				return EXPIRED;
			}
		}

		const hits = [];
		let failed = 0;
		for (const outcome of outcomes) {
			if (
				outcome.status === "rejected" ||
				this.host.epoch(outcome.value.name) !== outcome.value.epoch
			) {
				failed++;
				continue;
			}
			const { name, epoch, hits: local } = outcome.value;
			hits.push(...local.map((hit) => ({ ...hit, name, epoch })));
		}
		hits.sort((a, b) => b.time - a.time || a.name.localeCompare(b.name, "en") || b.seq - a.seq);
		const shown = hits.slice(0, OWNER_SEARCH_HITS);
		search.hits = shown.map(({ name, epoch, id, seq, at }) => ({ name, epoch, id, seq, at }));
		this.kv.put(this.key, search);
		const limits = [
			...(failed
				? [`Searched ${names.length - failed} of ${names.length} conversations. Try /search again.`]
				: []),
			...(!name && existing.length > MAX_CHATS
				? [
						`Search covers main and the ${MAX_CHATS - 1} most recently used named conversations. Use /search --in NAME TEXT for another conversation.`,
					]
				: []),
		];
		if (!shown.length) {
			return [
				failed === names.length && failed
					? "Search is unavailable."
					: "No matches in the recent saved messages.",
				...limits,
			].join("\n");
		}

		return {
			text: [
				"Matches · newest first",
				...shown.map(
					(hit, index) =>
						`${this.host.displayName(hit.name)} · ${new Date(hit.time).toISOString().slice(0, 16).replace("T", " ")} UTC · ${speaker(hit.role)}\n/search_view ${id} ${index + 1}\n${hit.text}`,
				),
				"Send a /search_view command above to read nearby messages. Results last 10 minutes.",
				...limits,
			].join("\n\n"),
			buttons: [],
			transcript: true,
		};
	}

	async view(input: string): Promise<Reply> {
		const [, id, number, direction = "0"] =
			/^([a-f\d]{12}) ([1-8])(?: (-?[1-9]|0))?$/u.exec(input.replaceAll(/\s+/gu, " ")) ?? [];
		const page = Number(direction);
		if (!id || !number) {
			return "Send a /search_view command from your search results.";
		}
		const search = this.current(id);
		if (!search) {
			return EXPIRED;
		}
		const hit = search.hits[Number(number) - 1];
		if (!hit) {
			return "Choose a match number from your search.";
		}
		const { name, epoch, seq, at } = hit;
		if (this.host.epoch(name) !== epoch) {
			return UNAVAILABLE;
		}
		try {
			const context = await this.host.view(name, hit.id, seq, at, page);
			if (!context || this.host.epoch(name) !== epoch) {
				return UNAVAILABLE;
			}
			if (!this.current(id)) {
				return EXPIRED;
			}
			const command = `/search_view ${id} ${number}`;
			return {
				text: [
					`${this.host.displayName(name)} · match ${number}${page ? (page < 0 ? " · older messages" : " · newer messages") : ""}`,
					...context.rows.map(
						(row) => `${row.match ? "Match · " : ""}${speaker(row.role)}\n${row.text}`,
					),
					...(!context.rows.length ? ["No readable messages on this page."] : []),
					...(context.older && page !== 1 ? [`Older: ${command} ${page - 1}`] : []),
					...(page !== 0 ? [`Back to match: ${command}`] : []),
					...(context.newer && page !== -1 ? [`Newer: ${command} ${page + 1}`] : []),
				].join("\n\n"),
				buttons: [],
				transcript: true,
			};
		} catch {
			return "Couldn't read this conversation. Try /search_view again.";
		}
	}

	private current(id: string) {
		const search = this.kv.get<Search>(this.key);
		return search?.id === id && search.until > Date.now() ? search : undefined;
	}
}
