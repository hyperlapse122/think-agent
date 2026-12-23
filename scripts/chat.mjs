import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const HISTORY = 6;
const RETRY_MS = 2000;
const secret = process.env.OWNER_CLIENT_SECRET;
const url = URL.parse("/owner/chat", process.env.OWNER_CLIENT_ORIGIN);
const isLocal = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
if (!secret || !url || (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal))) {
	process.stderr.write(
		"Set OWNER_CLIENT_ORIGIN to the Worker's https address, and OWNER_CLIENT_SECRET.\n",
	);
	process.exit(2);
}
url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

const input = createInterface({ input: process.stdin });
const shown = new Set();
const running = new Set();
let socket;
let hasHistory = false;
let wasOpen = false;
let quitting = false;

// Page and message text must not control the terminal.
const print = (text) => process.stdout.write(text.replaceAll(/[\p{Cc}--[\n\t]]/gv, ""));

function textOf({ parts }) {
	return parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function showMessages(messages) {
	const recent = hasHistory ? messages : messages.slice(-HISTORY);
	hasHistory = true;
	for (const message of messages) {
		// The start of a stream marks its reply as shown.
		if (!shown.has(message.id) && recent.includes(message)) {
			print(`${message.role === "user" ? "> " : ""}${textOf(message)}\n`);
		}
		shown.add(message.id);
	}
}

function showChunk({ id, body, done, error }) {
	running.add(id);
	if (error) {
		print(`\n[error] ${body ?? ""}\n`);
	} else if (body) {
		const chunk = JSON.parse(body);
		if (chunk.type === "start") {
			shown.add(chunk.messageId);
		} else if (chunk.type === "text-delta") {
			print(chunk.delta);
		} else if (chunk.type === "tool-input-available") {
			print(`\n[${chunk.toolName}]\n`);
		}
	}
	if (done) {
		running.delete(id);
		print("\n");
	}
}

function connect() {
	socket = new WebSocket(url, { headers: { authorization: `Bearer ${secret}` } });
	socket.addEventListener("open", () => {
		wasOpen = true;
	});
	socket.addEventListener("message", ({ data }) => {
		const frame = JSON.parse(data);
		if (frame.type === "cf_agent_chat_messages") {
			showMessages(frame.messages);
		} else if (frame.type === "cf_agent_stream_resuming") {
			// The server sends a turn that already runs only to a client that asks for it.
			running.add(frame.id);
			send({ type: "cf_agent_stream_resume_ack", id: frame.id });
		} else if (frame.type === "cf_agent_use_chat_response") {
			showChunk(frame);
		}
	});
	socket.addEventListener("close", () => {
		running.clear();
		if (quitting) {
			process.exit();
		}
		if (!wasOpen) {
			process.stderr.write("Can't connect. Check the address and the secret.\n");
			process.exit(1);
		}
		process.stderr.write("Connection lost. Connecting again.\n");
		setTimeout(connect, RETRY_MS);
	});
	socket.addEventListener("error", () => {});
}

function send(frame) {
	if (socket.readyState !== WebSocket.OPEN) {
		process.stderr.write("Not connected. Send it again in a moment.\n");
		return false;
	}
	socket.send(JSON.stringify(frame));
	return true;
}

input.on("line", (line) => {
	const text = line.trim();
	if (text === "/quit") {
		input.close();
	} else if (text === "/stop") {
		for (const id of running) {
			send({ type: "cf_agent_chat_request_cancel", id });
		}
	} else if (text) {
		const message = { id: randomUUID(), role: "user", parts: [{ type: "text", text }] };
		const body = JSON.stringify({ messages: [message] });
		const id = `client:${randomUUID()}`;
		if (send({ type: "cf_agent_use_chat_request", id, init: { method: "POST", body } })) {
			shown.add(message.id);
		}
	}
});
input.on("close", () => {
	quitting = true;
	if (socket.readyState === WebSocket.CLOSED) {
		process.exit();
	}
	socket.close();
});
connect();
