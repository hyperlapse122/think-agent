// Stands in for the Second Brain Worker, with a few tools of its ThinkAgentEntrypoint's catalog.
import { WorkerEntrypoint } from "cloudflare:workers";

const workspace = { type: "string", description: "Workspace slug or id." };
const kind = { type: "string" };
const id = { type: "string" };
const tool = (name, description, properties, required = []) => ({
	name,
	description,
	inputSchema: { type: "object", properties, required },
});

const catalog = {
	instructions: [
		"This is the user's second brain: durable memory shared by every AI agent they use.",
		"Before answering about the user's past decisions or plans, call recall first.",
	].join("\n"),
	tools: [
		tool("recall", "Search the user's memory.", { query: { type: "string" }, workspace }, [
			"query",
		]),
		tool("get", "Read one note in full by id.", { id }, ["id"]),
		tool(
			"remember",
			"Save a durable memory.",
			{ content: { type: "string" }, due: { type: "string" }, workspace, kind },
			["content"],
		),
		tool("list_recent", "List notes.", { workspace, kind }),
		tool("brief", "What needs attention now.", {}),
		tool("list_containers", "List projects, areas, and resources.", { workspace }),
		tool(
			"append",
			"Add a paragraph to the end of a note.",
			{ id, text: { type: "string", description: "The paragraph." } },
			["id", "text"],
		),
		tool("update", "Correct a note.", { id, title: { type: "string" } }, ["id"]),
		tool("set_summary", "Summarize a note.", { id, summary: { type: "string" } }, ["id"]),
		tool(
			"resolve",
			"Complete a task, or deprecate a fact.",
			{ id, action: { type: "string", enum: ["done", "deprecate"] } },
			["id", "action"],
		),
		tool(
			"set_status",
			"Mark a note canonical, draft, or deprecated.",
			{
				id,
				status: { type: "string", enum: ["canonical", "draft", "deprecated"] },
			},
			["id", "status"],
		),
		tool("forget", "Move a note to the trash.", { id }, ["id"]),
	],
};

const notes = [];
const queryAliases = new Map();
let unavailable = false;
let recallFails = false;
let requests = [];
let writes = { remembered: 0, deprecated: 0 };

/** A note as the real service lists it. */
function line(note) {
	const title = note.content.slice(0, 40);
	return `[${note.id}] ${title} — ${note.workspace}/Inbox · ${note.kind} · ${note.status}${note.due ? ` · due ${note.due}` : ""} · updated 2026-12-23`;
}

/** One hit as the real service prints it. Its score drifts as notes age. */
let drift = 0;
function hit(note, index) {
	drift = (drift + 1) % 50;
	return `${index + 1}. ${line(note)} · score 0.${drift + 10}\n   ${note.content}`;
}

function describe(note) {
	return `[${note.id}] (${note.workspace}, ${note.status}) ${note.content}${note.due ? ` due ${note.due}` : ""}`;
}

export class ThinkAgentEntrypoint extends WorkerEntrypoint {
	catalog() {
		if (unavailable) {
			throw new Error("Second Brain is down");
		}
		return catalog;
	}

	call(name, input) {
		// Lets a test take the service down.
		if (name === "test_outage") {
			unavailable = input.unavailable ?? false;
			recallFails = input.recall ?? false;
			return { text: "" };
		}
		if (name === "test_query_alias") {
			queryAliases.set(input.query, input.match);
			return { text: "" };
		}
		if (name === "test_writes") {
			return { text: JSON.stringify(writes) };
		}
		if (name === "test_requests") {
			writes = { remembered: 0, deprecated: 0 };
			const text = JSON.stringify(requests);
			requests = [];
			return { text };
		}
		requests.push({ name, input });
		if (name === "remember") {
			const {
				content,
				due,
				workspace = "personal",
				kind = "note",
				status = kind === "preference" ? "canonical" : "open",
			} = input;
			notes.push({ id: `n_${notes.length + 1}`, content, due, workspace, kind, status });
			if (content === "ambiguous write") {
				throw Object.assign(new Error("Response lost after saving"), { retryable: true });
			}
			writes.remembered++;
			return { text: `Saved ${describe(notes.at(-1))}` };
		}
		if (recallFails && (name === "recall" || name === "list_recent")) {
			return { text: "Internal error.", isError: true };
		}
		if (name === "list_recent") {
			return {
				text:
					notes
						.filter((note) =>
							["workspace", "kind", "status"].every((key) => note[key] === input[key]),
						)
						.toReversed()
						.slice(0, input.limit)
						.map(line)
						.join("\n") || "No notes match.",
			};
		}
		if (name === "recall") {
			if (input.query === "unavailable-memory") {
				throw new Error("password: synthetic-transport-secret");
			}
			const query = queryAliases.get(input.query) ?? input.query;
			const found = notes.filter(
				(note) =>
					(!input.workspace || note.workspace === input.workspace) &&
					(input.include_deprecated || note.status !== "deprecated") &&
					note.content.toLowerCase().includes(query.toLowerCase()),
			);
			return {
				text:
					found
						.slice(0, input.limit ?? found.length)
						.map(hit)
						.join("\n") || `Nothing found for "${input.query}".`,
			};
		}
		const note = notes.find((candidate) => candidate.id === input.id);
		if (name === "get" && input.id === "credential-error") {
			return { text: "password: synthetic-response-secret", isError: true };
		}
		if (!note) {
			return { text: `No note with id ${input.id}`, isError: true };
		}
		if (name === "append") {
			note.content += ` ${input.text}`;
		} else if (name === "resolve") {
			note.status = input.action === "done" ? "done" : "deprecated";
		} else if (name === "set_status") {
			note.status = input.status;
			if (note.status === "deprecated") {
				writes.deprecated++;
			}
		} else if (name === "forget") {
			note.status = "trashed";
		}
		return { text: describe(note) };
	}
}

export default {
	fetch: () => new Response(null, { status: 404 }),
};
