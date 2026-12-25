import { routeOwnerMessage } from "@h82/channels";
import { Deliveries, DELIVERY_DESTINATION_KEY } from "./deliveries.ts";
import { ownerMessage, TELEGRAM_PROVIDER } from "./telegram.ts";

export const DELIVERY_SAFETY_SMOKE = "delivery-safety-smoke";

const ownerId = 61_001;
const changedId = "61002";
const fixtureToken = "synthetic-delivery-token";
const body = "Synthetic delivery body";
const legacyBody = "Synthetic legacy delivery body";
const hidden = "Original destination could not be verified.";
const resendDenied =
	"Cannot resend this delivery because its original destination could not be verified.";

function check(condition: unknown): asserts condition {
	if (!condition) {
		throw new Error("Delivery safety smoke assertion failed");
	}
}

function checkOwnerRouting() {
	const owner = { provider: TELEGRAM_PROVIDER, sender: String(ownerId) };
	const message = { ...owner, direct: true, text: "/deliveries" };
	check(routeOwnerMessage({ ...message, provider: "synthetic-other" }, owner) === undefined);
	check(routeOwnerMessage({ ...message, direct: false }, owner) === undefined);
	const route = ownerMessage(
		{
			update_id: 1,
			message: {
				message_id: 1,
				date: 1,
				from: { id: ownerId },
				chat: { id: ownerId, type: "private" },
				text: message.text,
			},
		},
		owner.sender,
	);
	check(route?.session === "main" && route.input === message.text);
}

function unexpected(): never {
	throw new Error("Unexpected delivery task wait in smoke");
}

const step = {
	do: async (_name: string, work: () => Promise<number | null>) => work(),
	sleep: unexpected,
	sleepUntil: unexpected,
};

export function clearDeliverySafetyFixture({ sql, kv }: DurableObjectStorage) {
	sql.exec("DROP TABLE IF EXISTS deliveries");
	kv.delete(DELIVERY_DESTINATION_KEY);
}

export async function exerciseDeliverySafety(storage: DurableObjectStorage) {
	checkOwnerRouting();
	const { sql } = storage;
	sql.exec(`CREATE TABLE deliveries (
		id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
		parts TEXT NOT NULL, buttons TEXT, next INTEGER NOT NULL DEFAULT 0,
		rejections INTEGER NOT NULL DEFAULT 0, run INTEGER NOT NULL DEFAULT 1,
		state TEXT NOT NULL DEFAULT 'pending', not_before INTEGER,
		created INTEGER NOT NULL, updated INTEGER NOT NULL
	)`);
	for (const state of ["pending", "sending"]) {
		sql.exec(
			`INSERT INTO deliveries (key, kind, parts, state, created, updated)
			VALUES (?, 'alert', ?, ?, ?, ?)`,
			`legacy-${state}`,
			JSON.stringify([legacyBody]),
			state,
			Date.now(),
			Date.now(),
		);
	}

	const starts: Array<{ id: number; run: number }> = [];
	const sends: Array<{ to: string; text: string }> = [];
	const open = (recipient: string) => {
		const queue = new Deliveries(
			storage,
			{ TELEGRAM_OWNER_ID: recipient, TELEGRAM_BOT_TOKEN: fixtureToken },
			async (id, run): Promise<object> => {
				starts.push({ id, run });
				await queue.deliver({ id }, step);
				return {};
			},
			async ({ TELEGRAM_OWNER_ID }, text) => {
				sends.push({ to: TELEGRAM_OWNER_ID, text });
				return "sent";
			},
		);
		queue.setUp();
		return queue;
	};

	const original = open(String(ownerId));
	await original.resume();
	check(starts.length === 0 && sends.length === 0);
	const legacy = sql
		.exec<{ id: number; state: string }>("SELECT id, state FROM deliveries ORDER BY id")
		.toArray();
	check(legacy.length === 2 && legacy[0]?.state === "failed" && legacy[1]?.state === "uncertain");

	check(original.insert({ key: "bound", kind: "alert", text: body }));
	const { id } = sql.exec<{ id: number }>("SELECT id FROM deliveries WHERE key = 'bound'").one();
	const changed = open(changedId);
	await changed.deliver({ id }, step);
	const changedPreview = await changed.ownerCommand("/deliveries");
	check(changedPreview.includes(`${id} failed alert: ${hidden}`));
	check(!changedPreview.includes(body));
	check((await changed.ownerCommand(`/deliveries resend ${id}`)) === resendDenied);
	check(starts.length === 0 && sends.length === 0);

	const restored = open(String(ownerId));
	const restoredPreview = await restored.ownerCommand("/deliveries");
	check(restoredPreview.includes(`${id} failed alert: ${body}`));
	check(!restoredPreview.includes(legacyBody));
	for (const row of legacy) {
		check(restoredPreview.includes(`${row.id} ${row.state} alert: ${hidden}`));
		check((await restored.ownerCommand(`/deliveries resend ${row.id}`)) === resendDenied);
	}
	check(starts.length === 0 && sends.length === 0);

	check((await restored.ownerCommand(`/deliveries resend ${id}`)) === `Resending delivery ${id}.`);
	check(starts.at(0)?.id === id && starts.at(0)?.run === 2 && starts.at(1) === undefined);
	check(
		sends.at(0)?.to === String(ownerId) && sends.at(0)?.text === body && sends.at(1) === undefined,
	);
	return restored.sent("bound");
}
