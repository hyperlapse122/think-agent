import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";

/** Reads the tables of a backup as objects. */
function tablesOf(archive) {
	const lines = archive
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
	const columns = new Map(lines[0].tables.map((table) => [table.name, table.columns]));
	const tables = new Map([...columns.keys()].map((name) => [name, []]));
	for (const line of lines.slice(1)) {
		if (Array.isArray(line) && line[0] !== "kv") {
			const [name, values] = line;
			tables
				.get(name)
				.push(Object.fromEntries(columns.get(name).map((column, i) => [column, values[i]])));
		}
	}
	return tables;
}

const isTool = ({ type }) => type.startsWith("tool-");

/** Whether a stored message ends with the word, after each named tool gave a result. */
function answers(content, word, used) {
	const parts = content ? JSON.parse(content).parts : [];
	const worked = parts
		.filter((part) => isTool(part) && part.state === "output-available")
		.map(({ type }) => type);
	const answer = parts
		.slice(parts.findLastIndex(isTool) + 1)
		.map(({ text = "" }) => text)
		.join("");
	return answer.includes(word) && used.every((name) => worked.some((type) => type.endsWith(name)));
}

/**
 * Has the live agent answer with a tool, send a reminder and, with memory, use its notes. The
 * update looks like one from Telegram, and the results come from the backup endpoint. The answers
 * also arrive in the owner's chat with the staging bot.
 */
export async function checkStaging({
	origin,
	webhookSecret,
	backupSecret,
	ownerId,
	memory = false,
	timeoutMs = 240_000,
	intervalMs = 5000,
	request = fetch,
	log = (line) => process.stdout.write(`${line}\n`),
}) {
	const owner = Number(ownerId);
	let updateId = Date.now();
	const nonce = randomUUID().slice(0, 8);

	async function send(text) {
		const id = updateId++;
		const user = { id: owner, is_bot: false, first_name: "Owner" };
		const response = await request(`${origin}/messengers/telegram/webhook`, {
			method: "POST",
			headers: { "x-telegram-bot-api-secret-token": webhookSecret },
			body: JSON.stringify({
				update_id: id,
				message: {
					message_id: id,
					date: Math.floor(Date.now() / 1000),
					text,
					from: user,
					chat: { id: owner, type: "private", first_name: "Owner" },
				},
			}),
		});
		if (!response.ok) {
			throw new Error(`The webhook answered ${response.status}`);
		}
		return id;
	}

	async function until(what, find) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const response = await request(`${origin}/owner/backup`, {
				headers: { authorization: `Bearer ${backupSecret}` },
			});
			if (!response.ok) {
				throw new Error(`The backup endpoint answered ${response.status}`);
			}
			if (find(tablesOf(await response.text()))) {
				log(`Passed: ${what}`);
				return;
			}
			await setTimeout(intervalMs);
		}
		throw new Error(`Timed out: ${what}`);
	}

	/** Sends a request, and waits for an answer with the word after the named tools worked. */
	async function askFor(what, text, word, used) {
		const id = await send(text);
		await until(
			what,
			(tables) =>
				tables.get("runs").some((run) => run.id.endsWith(`:${id}`) && run.status === "completed") &&
				tables
					.get("cf_agents_session_messages")
					.some(({ role, content }) => role === "assistant" && answers(content, word, used)),
		);
	}

	await askFor(
		"an answer that used a tool",
		`Write the word file-${nonce} to /workspace/staging.txt, read it back, and say it.`,
		`file-${nonce}`,
		["write", "read"],
	);

	// A sent row no longer holds its text.
	const remindedAt = Date.now();
	const due = new Date(remindedAt + 60_000).toISOString();
	await send(`Remind me once at ${due} with exactly this text: reminder-${nonce}`);
	await until("a reminder", (tables) =>
		tables
			.get("deliveries")
			.some(
				({ kind, state, created }) =>
					kind === "reminder" && state === "sent" && created >= remindedAt,
			),
	);

	if (memory) {
		await askFor(
			"a note saved and recalled",
			`Remember this note: the staging word is memory-${nonce}. Then recall it, and tell me the word.`,
			`memory-${nonce}`,
			["remember", "recall"],
		);
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { ORIGIN, WEBHOOK_SECRET, OWNER_BACKUP_SECRET, TELEGRAM_OWNER_ID, MEMORY_ENABLED } =
		process.env;
	try {
		await checkStaging({
			origin: ORIGIN,
			webhookSecret: WEBHOOK_SECRET,
			backupSecret: OWNER_BACKUP_SECRET,
			ownerId: TELEGRAM_OWNER_ID,
			memory: MEMORY_ENABLED === "true",
		});
	} catch (error) {
		// The message holds no secret, and the public log must not show the Worker's address.
		process.stderr.write(
			`Staging check failed. ${error.message.replaceAll(ORIGIN ?? "\n", "[origin]")}\n`,
		);
		process.exitCode = 1;
	}
}
