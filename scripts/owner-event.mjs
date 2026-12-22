import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

const [command, file, ...extra] = process.argv.slice(2);
if (extra.length || (command === "submit" ? !file : command !== "test" || file)) {
	console.error("Usage: node scripts/owner-event.mjs submit <event.json> | test");
	process.exit(2);
}

try {
	const secret = process.env.OWNER_EVENT_SECRET;
	const url = new URL("/events/webhook", process.env.OWNER_EVENT_ORIGIN);
	if (
		!secret ||
		url.username ||
		url.password ||
		(url.protocol !== "https:" &&
			!(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
	) {
		throw new Error();
	}
	const body =
		command === "test"
			? JSON.stringify({ id: randomUUID(), text: "Owner event webhook test" })
			: await readFile(file);
	const response = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json", "x-owner-event-secret": secret },
		body,
		redirect: "error",
		signal: AbortSignal.timeout(10_000),
	});
	switch (response.status) {
		case 202:
			console.log("Event queued");
			break;
		case 200:
			console.log("Event already accepted");
			break;
		default:
			console.error(`Event rejected (HTTP ${response.status})`);
			process.exitCode = 1;
	}
} catch {
	console.error("Event submission failed. Check the file, Worker origin, and secret environment variable.");
	process.exitCode = 1;
}
