import { DurableObject } from "cloudflare:workers";
import { Deliveries } from "./deliveries.ts";
import type { Outgoing } from "./deliveries.ts";
import { EVENT_PATH, EventLog, eventWebhook } from "./events.ts";
import type { OwnerEvent } from "./events.ts";

const CLEANUP_DELAY_MS = 60_000;
const EXPECTED_EVENT_LIMIT = 50;
const FIRST = { id: "first", text: "First notification", mode: "notify" } satisfies OwnerEvent;
const RECOVERY = {
	id: "recovery",
	text: "Recovery notification",
	mode: "notify",
} satisfies OwnerEvent;

const REJECTED = {
	id: "launcher-rejected",
	text: "Launcher rejection notification",
	mode: "notify",
} satisfies OwnerEvent;

type Launch = { id: number; run: number; parts: string };

function requireCheck(condition: boolean) {
	if (!condition) {
		throw new Error("Event smoke assertion failed");
	}
}

type ExerciseStage =
	| "setup"
	| "authorization"
	| "replay"
	| "rejection"
	| "capacity"
	| "acknowledgement"
	| "overflow"
	| "delivery-rollback"
	| "delivery-replay"
	| "delivery-recovery"
	| "delivery-uncertain";
export type EventStage = ExerciseStage | "release" | "storage" | "cleanup";

async function exerciseAtomicDelivery(
	storage: DurableObjectStorage,
	env: Env,
	enter: (stage: ExerciseStage) => void,
) {
	const message: Outgoing = {
		key: "smoke:atomic-delivery",
		kind: "alert",
		text: "Synthetic job notification",
	};
	const { sql } = storage;
	const cursor = () =>
		sql.exec<{ sequence: number }>("SELECT sequence FROM delivery_smoke_cursor").one().sequence;
	const rows = () =>
		sql
			.exec<Launch & { key: string; state: string }>(
				"SELECT id, key, run, parts, state FROM deliveries",
			)
			.toArray();
	const launches: Array<{ id: number; run: number }> = [];
	const sends: Array<string> = [];
	const lostLaunch = new Error("Fixture lost delivery launch");
	const interrupted = new Error("Fixture interrupted delivery");
	const send = async (_env: unknown, text: string) => {
		sends.push(text);
		throw interrupted;
	};
	const queue = new Deliveries(
		storage,
		env,
		async (id, run) => {
			launches.push({ id, run });
			throw lostLaunch;
		},
		send,
	);
	queue.setUp();
	sql.exec("CREATE TABLE delivery_smoke_cursor (sequence INTEGER NOT NULL)");
	sql.exec("INSERT INTO delivery_smoke_cursor VALUES (0)");

	enter("delivery-rollback");
	const rollback = new Error("Fixture aborted transaction");
	try {
		storage.transactionSync(() => {
			sql.exec("UPDATE delivery_smoke_cursor SET sequence = 1");
			requireCheck(queue.insert(message));
			const [inserted, extra] = rows();
			requireCheck(cursor() === 1 && !extra && inserted?.key === message.key);
			throw rollback;
		});
		throw new Error("Fixture transaction did not throw");
	} catch (error) {
		requireCheck(error === rollback);
	}
	await queue.launchPending(message.key);
	requireCheck(cursor() === 0 && rows().length === 0 && launches.length === 0);

	enter("delivery-recovery");
	storage.transactionSync(() => {
		sql.exec("UPDATE delivery_smoke_cursor SET sequence = 1");
		requireCheck(queue.insert(message));
	});
	await storage.sync();
	const [pending, duplicate] = rows();
	requireCheck(
		cursor() === 1 &&
			!duplicate &&
			pending?.key === message.key &&
			pending.state === "pending" &&
			pending.run === 1 &&
			pending.parts === JSON.stringify([message.text]) &&
			launches.length === 0,
	);
	if (!pending) {
		throw new Error("Fixture lost committed delivery");
	}
	try {
		await queue.launchPending(message.key);
		throw new Error("Fixture launch did not throw");
	} catch (error) {
		requireCheck(error === lostLaunch);
	}
	requireCheck(cursor() === 1 && rows()[0]?.state === "pending" && launches.length === 1);

	enter("delivery-replay");
	const replacement = { ...message, text: "Synthetic replacement" };
	requireCheck(!queue.insert(replacement));
	requireCheck(rows().length === 1 && rows()[0]?.parts === pending.parts);

	function openQueue() {
		const reopened = new Deliveries(
			storage,
			env,
			async (id, run) => {
				launches.push({ id, run });
				await reopened.deliver(
					{ id },
					{
						do: async (_name, callback) => callback(),
						sleep: async () => {
							throw new Error("Unexpected fixture sleep");
						},
						sleepUntil: async () => {
							throw new Error("Unexpected fixture sleep");
						},
					},
				);
				return {};
			},
			send,
		);
		return reopened;
	}
	enter("delivery-recovery");
	try {
		await openQueue().resume();
		throw new Error("Fixture resumed task did not interrupt");
	} catch (error) {
		requireCheck(error === interrupted);
	}
	requireCheck(
		cursor() === 1 &&
			rows()[0]?.state === "sending" &&
			sends.length === 1 &&
			sends[0] === message.text &&
			launches.length === 2,
	);

	enter("delivery-uncertain");
	const recovered = openQueue();
	await recovered.resume();
	requireCheck(!recovered.insert(replacement));
	await recovered.launchPending(message.key);
	await recovered.resume();
	const [uncertain, extra] = rows();
	requireCheck(
		cursor() === 1 &&
			!extra &&
			uncertain?.id === pending.id &&
			uncertain.state === "uncertain" &&
			uncertain.run === pending.run &&
			uncertain.parts === pending.parts &&
			sends.length === 1 &&
			launches.length === 3 &&
			launches.every(({ id, run }) => id === pending.id && run === pending.run),
	);
	sql.exec("DELETE FROM deliveries WHERE key = ?", message.key);
}

async function exerciseEvents(
	storage: DurableObjectStorage,
	env: Env,
	enter: (stage: ExerciseStage) => void,
) {
	const secret = crypto.randomUUID();
	const log = new EventLog(storage.sql);
	const launched = Promise.withResolvers<void>();
	const releaseLaunch = Promise.withResolvers<void>();
	const launches = new Map<string, Array<Launch>>();
	let taskAttempts = 0;
	let admissions = 0;
	const deliveries = new Deliveries(storage, env, async (id, run) => {
		const { key, parts } = storage.sql
			.exec<{ key: string; parts: string }>("SELECT key, parts FROM deliveries WHERE id = ?", id)
			.one();
		const attempts = launches.get(key) ?? [];
		attempts.push({ id, run, parts });
		launches.set(key, attempts);
		if (key === `event:${FIRST.id}` && attempts.length === 1) {
			launched.resolve();
			await releaseLaunch.promise;
		}
		if (key === `event:${REJECTED.id}` && attempts.length === 1) {
			throw new Error("Fixture launcher rejected the request");
		}
		return {};
	});
	log.setUp();
	deliveries.setUp();

	const submit = async (
		event: OwnerEvent,
		{
			credential = secret,
			onAdmission,
			loseAcknowledgement = false,
		}: {
			credential?: string;
			onAdmission?: () => void;
			loseAcknowledgement?: boolean;
		} = {},
	) => {
		const response = await eventWebhook(
			new Request(`https://fixture.invalid${EVENT_PATH}`, {
				method: "POST",
				headers: { "x-owner-event-secret": credential },
				body: JSON.stringify(event),
			}),
			secret,
			(parsed) => {
				admissions++;
				const admission = log.admit(
					parsed,
					async (message) => {
						const inserted = await deliveries.enqueue(message);
						if (loseAcknowledgement) {
							throw new Error("Fixture lost acknowledgement");
						}
						return inserted;
					},
					async () => {
						taskAttempts++;
						throw new Error("Unexpected fixture task");
					},
				);
				onAdmission?.();
				return admission;
			},
		);
		return response.status;
	};
	const countDeliveries = () =>
		storage.sql.exec<{ total: number }>("SELECT COUNT(*) AS total FROM deliveries").one().total;

	function checkNotification(event: OwnerEvent, expectedLaunches: number) {
		const key = `event:${event.id}`;
		const [row, extra] = storage.sql
			.exec<Launch & { kind: string; state: string }>(
				"SELECT id, run, kind, parts, state FROM deliveries WHERE key = ?",
				key,
			)
			.toArray();
		const attempts = launches.get(key);
		requireCheck(
			!extra &&
				row?.kind === "event" &&
				row.state === "pending" &&
				row.parts === JSON.stringify([`Event: ${event.text}`]) &&
				attempts?.length === expectedLaunches &&
				attempts.every(
					({ id, run, parts }) => id === row.id && run === row.run && parts === row.parts,
				),
		);
	}

	async function checkRecovery(event: OwnerEvent, loseAcknowledgement: boolean) {
		requireCheck((await submit(event, { loseAcknowledgement })) === 503);
		checkNotification(event, 1);
		requireCheck((await submit({ ...event, mode: "task" })) === 409);
		requireCheck((await submit({ ...event, text: "Retry replacement" })) === 202);
		requireCheck((await submit(event)) === 200);
		checkNotification(event, 2);
	}

	enter("authorization");
	requireCheck((await submit(FIRST, { credential: "wrong-secret" })) === 401);
	requireCheck(admissions === 0 && launches.size === 0 && countDeliveries() === 0);

	enter("replay");
	const first = submit(FIRST);
	const duplicateAdmitted = Promise.withResolvers<void>();
	let duplicate: Promise<number> | undefined;
	try {
		await Promise.race([launched.promise, first]);
		duplicate = submit(
			{ ...FIRST, mode: "task", text: "Concurrent replacement" },
			{ onAdmission: duplicateAdmitted.resolve },
		);
		await Promise.race([duplicateAdmitted.promise, duplicate]);
	} finally {
		releaseLaunch.resolve();
	}
	requireCheck((await first) === 202 && (await duplicate) === 200);
	requireCheck((await submit({ ...FIRST, text: "Later replacement" })) === 200);
	requireCheck(countDeliveries() === 1 && taskAttempts === 0);
	checkNotification(FIRST, 1);
	enter("rejection");
	await checkRecovery(REJECTED, false);

	enter("capacity");
	for (let index = 2; index < EXPECTED_EVENT_LIMIT - 1; index++) {
		const event = { ...FIRST, id: `fill-${index}` };
		requireCheck((await submit(event)) === 202);
		checkNotification(event, 1);
	}
	enter("acknowledgement");
	await checkRecovery(RECOVERY, true);
	enter("overflow");
	requireCheck((await submit({ ...FIRST, id: "overflow" })) === 429);
	requireCheck((await submit(FIRST)) === 200 && (await submit(RECOVERY)) === 200);
	requireCheck(
		countDeliveries() === EXPECTED_EVENT_LIMIT && launches.size === EXPECTED_EVENT_LIMIT,
	);
	requireCheck(taskAttempts === 0);
	checkNotification(FIRST, 1);
	checkNotification(REJECTED, 2);
	checkNotification(RECOVERY, 2);
	return true;
}

export class EventSmoke extends DurableObject<Env> {
	smokeRelease() {
		return this.env.RELEASE_SHA;
	}

	async run(release: string, reportStage = false): Promise<boolean | EventStage> {
		// Older Workers treat any truthy RPC result as a pass.
		const failure = (stage: EventStage) => (reportStage ? stage : false);
		if (!release || release !== this.env.RELEASE_SHA) {
			return failure("release");
		}
		return this.ctx.blockConcurrencyWhile(async () => {
			const { storage } = this.ctx;
			let stage: EventStage = "storage";
			try {
				await storage.deleteAll();
				await storage.setAlarm(Date.now() + CLEANUP_DELAY_MS);
				try {
					const enter = (next: ExerciseStage) => {
						stage = next;
					};
					const deliveryEnv = {
						...this.env,
						TELEGRAM_OWNER_ID: "61001",
						TELEGRAM_BOT_TOKEN: "event-smoke",
					};
					stage = "setup";
					await exerciseAtomicDelivery(storage, deliveryEnv, enter);
					stage = "setup";
					return await exerciseEvents(storage, deliveryEnv, enter);
				} catch {
					return failure(stage);
				} finally {
					stage = "cleanup";
					await storage.deleteAll();
					await storage.deleteAlarm();
				}
			} catch {
				return failure(stage);
			}
		});
	}

	async alarm() {
		await this.ctx.blockConcurrencyWhile(() => this.ctx.storage.deleteAll());
	}
}
