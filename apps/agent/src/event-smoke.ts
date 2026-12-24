import { DurableObject } from "cloudflare:workers";
import { Deliveries } from "./deliveries.ts";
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
	| "overflow";
export type EventStage = ExerciseStage | "release" | "storage" | "cleanup";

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
					stage = "setup";
					return await exerciseEvents(storage, this.env, (next) => {
						stage = next;
					});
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
