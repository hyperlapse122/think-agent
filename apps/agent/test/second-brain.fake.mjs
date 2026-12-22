// Stands in for the Second Brain Worker, with a few tools of its ThinkAgentEntrypoint's catalog.
import { WorkerEntrypoint } from "cloudflare:workers";

const workspace = { type: "string", description: "Workspace slug or id." };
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
			{ content: { type: "string" }, due: { type: "string" }, workspace },
			["content"],
		),
		tool("brief", "What needs attention now.", {}),
		tool("list_containers", "List projects, areas, and resources.", { workspace }),
		tool(
			"append",
			"Add a paragraph to the end of a note.",
			{ id, text: { type: "string", description: "The paragraph." } },
			["id", "text"],
		),
		tool(
			"resolve",
			"Complete a task, or deprecate a fact.",
			{ id, action: { type: "string", enum: ["done", "deprecate"] } },
			["id", "action"],
		),
	],
};

const notes = [];
let unavailable = false;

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
			unavailable = input.unavailable;
			return { text: "" };
		}
		if (name === "remember") {
			const { content, due, workspace = "personal" } = input;
			notes.push({ id: `n_${notes.length + 1}`, content, due, workspace, status: "open" });
			return { text: `Saved ${describe(notes.at(-1))}` };
		}
		if (name === "recall") {
			const found = notes.filter((note) =>
				note.content.toLowerCase().includes(input.query.toLowerCase()),
			);
			return { text: found.map(describe).join("\n") || "Nothing found." };
		}
		const note = notes.find((candidate) => candidate.id === input.id);
		if (!note) {
			return { text: `No note with id ${input.id}`, isError: true };
		}
		if (name === "append") {
			note.content += ` ${input.text}`;
		} else if (name === "resolve") {
			note.status = input.action === "done" ? "done" : "deprecated";
		}
		return { text: describe(note) };
	}
}

export default {
	fetch: () => new Response(null, { status: 404 }),
};
