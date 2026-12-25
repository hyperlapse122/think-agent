import "../src/index.ts";
import { getAgentByName } from "agents";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { Assistant } from "../src/assistant.ts";
import { Deliveries } from "../src/deliveries.ts";
import type { Outgoing } from "../src/deliveries.ts";
import { deliver, fakeTelegram, model, resetFakes, update } from "./harness.ts";

vi.mock("../src/model.ts", async () => ({
	createModel: (await import("./harness.ts")).createModel,
}));

resetFakes();

const main = () => getAgentByName(exports.Assistant, "main");

async function tell(message: Partial<Outgoing> & { key: string }) {
	return runInDurableObject(await main(), (instance) =>
		instance.tell({ kind: "alert", text: message.key, ...message }),
	);
}

async function stateOf(key: string) {
	return runInDurableObject(
		await main(),
		(_instance, { storage }) =>
			storage.sql
				.exec<{ id: number; state: string; parts: string }>(
					"SELECT id, state, parts FROM deliveries WHERE key = ?",
					key,
				)
				.toArray()[0],
	);
}

async function command(id: number, text: string) {
	return (await (await deliver(update(id, text))).json<{ text: string }>()).text;
}

/** Answers `sendMessage` with `respond`, and records the texts. */
function telegramThat(respond: (attempt: number) => Response | Promise<Response>) {
	const texts: Array<string> = [];
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const body = await new Request(input, init).json<{
			text?: string;
			rich_message?: { blocks: Array<{ text: string }> };
		}>();
		texts.push(body.text ?? body.rich_message?.blocks[0]?.text ?? "");
		return respond(texts.length);
	});
	return texts;
}
const accepted = () => Response.json({ ok: true, result: {} });
const rejected = (code: number, retryAfter?: number) =>
	Response.json(
		{ ok: false, error_code: code, parameters: { retry_after: retryAfter } },
		{ status: code },
	);

const step = {
	do: async (_name: string, work: () => Promise<number | null>) => work(),
	sleep: async () => {},
	sleepUntil: async () => {},
};

it("preserves the original destination on duplicate insert and recovery under a different owner", async () => {
	const fixture = exports.EventSmoke.getByName("delivery-owner");
	const send = vi.fn(async () => "sent" as const);
	const owner = { ...env, TELEGRAM_OWNER_ID: "61001" };
	const changed = { ...owner, TELEGRAM_OWNER_ID: "61002" };
	const message = { key: "original-owner", kind: "alert", text: "Private result" } as const;
	await runInDurableObject(fixture, (_, { storage }) => {
		const queue = new Deliveries(storage, owner, async () => ({}), send);
		queue.setUp();
		expect(queue.insert(message)).toBe(true);
	});
	await runInDurableObject(fixture, async (_, { storage }) => {
		const { id } = storage.sql.exec<{ id: number }>("SELECT id FROM deliveries").one();
		const reopen = (config: Env) => {
			const queue = new Deliveries(
				storage,
				config,
				async (id) => {
					await queue.deliver({ id }, step);
					return {};
				},
				send,
			);
			queue.setUp();
			return queue;
		};
		const wrong = reopen(changed);
		expect(wrong.insert({ ...message, text: "Replacement" })).toBe(false);
		await wrong.resume();
		expect(send).not.toHaveBeenCalled();
		expect(await wrong.ownerCommand("/deliveries")).not.toContain(message.text);
		expect(await wrong.ownerCommand(`/deliveries resend ${id}`)).toContain("destination");
		expect(storage.sql.exec("SELECT run, state, parts FROM deliveries").one()).toEqual({
			run: 1,
			state: "failed",
			parts: JSON.stringify([message.text]),
		});

		const original = reopen({ ...owner, TELEGRAM_BOT_TOKEN: "rotated-fixture-token" });
		expect(await original.ownerCommand("/deliveries")).toContain(message.text);
		expect(await original.ownerCommand(`/deliveries resend ${id}`)).toBe(
			`Resending delivery ${id}.`,
		);
		expect(send).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				TELEGRAM_OWNER_ID: owner.TELEGRAM_OWNER_ID,
				TELEGRAM_BOT_TOKEN: "rotated-fixture-token",
			}),
			message.text,
			expect.anything(),
		);
	});
});

it("refuses a provider mismatch even when the recipient binding matches", async () => {
	await runInDurableObject(
		exports.EventSmoke.getByName("delivery-provider"),
		async (_, { storage }) => {
			const start = vi.fn(async () => ({}));
			const send = vi.fn(async () => "sent" as const);
			const queue = new Deliveries(storage, env, start, send);
			queue.setUp();
			queue.insert({ key: "provider", kind: "alert", text: "Provider-bound result" });
			const { id, provider, destination_binding } = storage.sql
				.exec<{ id: number; provider: string; destination_binding: string }>(
					"SELECT id, provider, destination_binding FROM deliveries",
				)
				.one();
			expect(provider).toBe("telegram");
			expect(destination_binding).toMatch(/^[a-f0-9]{64}$/u);
			storage.sql.exec("UPDATE deliveries SET provider = 'other' WHERE id = ?", id);
			await queue.deliver({ id }, step);
			expect(send).not.toHaveBeenCalled();
			expect(await queue.ownerCommand(`/deliveries resend ${id}`)).toContain("destination");
			expect(start).not.toHaveBeenCalled();
		},
	);
});

it("migrates legacy deliveries without adopting the configured owner or erasing send history", async () => {
	await runInDurableObject(
		exports.EventSmoke.getByName("delivery-legacy"),
		async (_, { storage }) => {
			storage.sql.exec(`CREATE TABLE deliveries (
			id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
			parts TEXT NOT NULL, buttons TEXT, next INTEGER NOT NULL DEFAULT 0,
			rejections INTEGER NOT NULL DEFAULT 0, run INTEGER NOT NULL DEFAULT 1,
			state TEXT NOT NULL DEFAULT 'pending', not_before INTEGER, created INTEGER NOT NULL,
			updated INTEGER NOT NULL
		)`);
			const now = Date.now();
			for (const state of ["pending", "sending", "failed", "uncertain", "sent", "cancelled"]) {
				storage.sql.exec(
					`INSERT INTO deliveries (key, kind, parts, next, state, not_before, created, updated)
				VALUES (?, 'alert', '["legacy first","legacy remaining"]', 1, ?, ?, ?, ?)`,
					state,
					state,
					now + 60_000,
					now,
					now,
				);
			}
			const send = vi.fn(async () => "sent" as const);
			const start = vi.fn(async () => ({}));
			const queue = new Deliveries(storage, env, start, send);
			queue.setUp();
			queue.setUp();
			await queue.resume();
			expect(start).not.toHaveBeenCalled();
			expect(storage.sql.exec("SELECT state FROM deliveries ORDER BY id").toArray()).toEqual(
				["failed", "uncertain", "failed", "uncertain", "sent", "cancelled"].map((state) => ({
					state,
				})),
			);
			expect(await queue.ownerCommand("/deliveries")).not.toContain("legacy remaining");
			for (const id of [1, 2, 3, 4]) {
				await queue.deliver({ id }, step);
				expect(await queue.ownerCommand(`/deliveries resend ${id}`)).toContain("destination");
			}
			expect(send).not.toHaveBeenCalled();
			expect(await queue.ownerCommand("/deliveries dismiss 1")).toBe("Dismissed delivery 1.");
			expect(storage.sql.exec("SELECT next, parts FROM deliveries WHERE id = 2").one()).toEqual({
				next: 1,
				parts: '["legacy first","legacy remaining"]',
			});
			expect(queue.sent("sent")).toBe(true);
		},
	);
});

it("checks the destination again before retrying a rate-limited part", async () => {
	await runInDurableObject(
		exports.EventSmoke.getByName("delivery-rate-limit"),
		async (_, { storage }) => {
			const owner = { ...env, TELEGRAM_OWNER_ID: "61001" };
			let recipient = owner.TELEGRAM_OWNER_ID;
			const config = {
				...owner,
				get TELEGRAM_OWNER_ID() {
					return recipient;
				},
			};
			const send = vi.fn(async () => ({ retryAfter: 1 }));
			const queue = new Deliveries(storage, config, async () => ({}), send);
			queue.setUp();
			queue.insert({ key: "rate-limit", kind: "alert", text: "Original result" });
			const { id } = storage.sql.exec<{ id: number }>("SELECT id FROM deliveries").one();
			await queue.deliver(
				{ id },
				{
					...step,
					sleep: async () => {
						recipient = "61002";
					},
				},
			);
			expect(send).toHaveBeenCalledTimes(1);
			expect(storage.sql.exec("SELECT state, next, rejections FROM deliveries").one()).toEqual({
				state: "failed",
				next: 0,
				rejections: 1,
			});
		},
	);
});

it("rolls back the originating cursor and delivery together", async () => {
	await runInDurableObject(await main(), async (_agent, { storage }) => {
		const start = vi.fn(async () => ({}));
		const queue = new Deliveries(storage, env, start);
		const message: Outgoing = { key: "atomic-rollback", kind: "alert", text: "changed" };
		storage.sql.exec("CREATE TABLE delivery_cursor (sequence INTEGER NOT NULL)");
		storage.sql.exec("INSERT INTO delivery_cursor VALUES (0)");
		expect(() =>
			storage.transactionSync(() => {
				storage.sql.exec("UPDATE delivery_cursor SET sequence = 1");
				expect(queue.insert(message)).toBe(true);
				throw new Error("abort work after insertion");
			}),
		).toThrow("abort work after insertion");
		expect(storage.sql.exec("SELECT sequence FROM delivery_cursor").one()).toEqual({ sequence: 0 });
		expect(
			storage.sql.exec("SELECT id FROM deliveries WHERE key = ?", message.key).toArray(),
		).toEqual([]);
		await queue.launchPending(message.key);
		expect(start).not.toHaveBeenCalled();

		storage.sql.exec(`CREATE TRIGGER reject_delivery BEFORE INSERT ON deliveries
			BEGIN SELECT RAISE(ABORT, 'delivery insert failed'); END`);
		try {
			expect(() =>
				storage.transactionSync(() => {
					storage.sql.exec("UPDATE delivery_cursor SET sequence = 1");
					queue.insert(message);
				}),
			).toThrow("delivery insert failed");
			expect(storage.sql.exec("SELECT sequence FROM delivery_cursor").one()).toEqual({
				sequence: 0,
			});
		} finally {
			storage.sql.exec("DROP TRIGGER reject_delivery");
		}
	});
});

it("recovers a committed delivery and cursor after a post-commit launch fails", async () => {
	const texts = telegramThat(accepted);
	const message: Outgoing = { key: "atomic-recovery", kind: "alert", text: "original change" };
	await runInDurableObject(await main(), (_agent, { storage }) => {
		const start = vi.fn(async () => {
			expect(storage.sql.exec("SELECT sequence FROM recovery_cursor").one()).toEqual({
				sequence: 1,
			});
			throw new Error("launch failed");
		});
		const queue = new Deliveries(storage, env, start);
		storage.sql.exec("CREATE TABLE recovery_cursor (sequence INTEGER NOT NULL)");
		storage.sql.exec("INSERT INTO recovery_cursor VALUES (0)");
		storage.transactionSync(() => {
			storage.sql.exec("UPDATE recovery_cursor SET sequence = 1");
			expect(queue.insert(message)).toBe(true);
			expect(queue.insert({ ...message, text: "replacement" })).toBe(false);
		});
		expect(start).not.toHaveBeenCalled();
		return expect(queue.launchPending(message.key)).rejects.toThrow("launch failed");
	});
	expect(await stateOf(message.key)).toMatchObject({
		state: "pending",
		parts: '["original change"]',
	});
	expect(texts).toEqual([]);
	await abortAllDurableObjects();
	await vi.waitFor(async () => expect(await stateOf(message.key)).toMatchObject({ state: "sent" }));
	await runInDurableObject(await main(), (_agent, { storage }) => {
		expect(storage.sql.exec("SELECT sequence FROM recovery_cursor").one()).toEqual({ sequence: 1 });
	});
	expect(texts).toEqual(["original change"]);
});

it("sends one message for a key and forgets its text", async () => {
	const texts = telegramThat(accepted);
	expect(await tell({ key: "once" })).toBe(true);
	expect(await tell({ key: "once" })).toBe(false);
	await vi.waitFor(async () => expect(await stateOf("once")).toMatchObject({ state: "sent" }));
	expect(texts).toEqual(["once"]);
	expect((await stateOf("once"))?.parts).toBe("[]");
});

it("recovers the original event on concurrent retries after the launcher rejects", async () => {
	const texts = telegramThat(accepted);
	const event = { id: "retry", mode: "notify" as const, text: "original" };
	const key = "event:retry";
	await runInDurableObject(await main(), async (agent, { storage }) => {
		const launch = vi.spyOn(agent.tasks, "run").mockRejectedValueOnce(new Error("launch failed"));
		try {
			await expect(agent.enqueueOwnerEvent(event)).rejects.toThrow("launch failed");
		} finally {
			launch.mockRestore();
		}
		expect(storage.sql.exec("SELECT state FROM deliveries WHERE key = ?", key).one()).toEqual({
			state: "pending",
		});
		const retry = { ...event, text: "replacement" };
		expect(
			await Promise.all([agent.enqueueOwnerEvent(retry), agent.enqueueOwnerEvent(retry)]),
		).toEqual([202, 200]);
	});
	await vi.waitFor(async () => expect(await stateOf(key)).toMatchObject({ state: "sent" }));
	expect(texts).toEqual(["Event: original"]);
});

it("joins the current pending run and leaves other delivery states alone", async () => {
	telegramThat(accepted);
	await runInDurableObject(await main(), async (agent, { storage }) => {
		const message = { key: "replay", kind: "event" as const, text: "event" };
		const queue = new Deliveries(storage, env, async () => ({}));
		queue.insert({ ...message, text: "original", notBefore: Date.now() + 60_000 });
		const { id } = storage.sql
			.exec<{ id: number }>("UPDATE deliveries SET run = 2 WHERE key = ? RETURNING id", message.key)
			.one();
		const launch = vi.spyOn(agent.tasks, "run");
		try {
			expect(await Promise.all([agent.tell(message), agent.tell(message)])).toEqual([false, false]);
			expect(launch.mock.settledResults).toMatchObject([
				{ value: { accepted: true } },
				{ value: { accepted: false } },
			]);
			expect(launch).toHaveBeenCalledWith(
				"deliver@v1",
				{ id, run: 2 },
				{ idempotencyKey: `delivery:${id}:2`, retain: false },
			);
			launch.mockClear();
			for (const state of ["sending", "sent", "failed", "uncertain", "cancelled"]) {
				storage.sql.exec("UPDATE deliveries SET state = ? WHERE id = ?", state, id);
				expect(await agent.tell(message)).toBe(false);
				expect(storage.sql.exec("SELECT state FROM deliveries WHERE id = ?", id).one()).toEqual({
					state,
				});
			}
			expect(launch).not.toHaveBeenCalled();
		} finally {
			launch.mockRestore();
		}
	});
});

it("splits a long text and never cuts an emoji", async () => {
	const texts = telegramThat(accepted);
	const text = `${"a".repeat(3999)}🎉${"b".repeat(4000)}`;
	await tell({ key: "long", text });
	await vi.waitFor(async () => expect(await stateOf("long")).toMatchObject({ state: "sent" }));
	expect(texts.join("")).toBe(text);
	expect(texts.every((part) => part.length <= 4000 && part.isWellFormed())).toBe(true);
});

it("waits out a rate limit, and gives up on a permanent rejection", async () => {
	const texts = telegramThat((attempt) => (attempt === 1 ? rejected(429, 1) : accepted()));
	await tell({ key: "limited" });
	await vi.waitFor(async () => expect(await stateOf("limited")).toMatchObject({ state: "sent" }), {
		timeout: 8000,
	});
	expect(texts).toHaveLength(2);

	telegramThat(() => rejected(400));
	await tell({ key: "refused" });
	await vi.waitFor(async () => expect(await stateOf("refused")).toMatchObject({ state: "failed" }));
});

it("marks a send that a restart cut off as uncertain, and resends it only on command", async () => {
	const never = Promise.withResolvers<Response>();
	const texts = telegramThat(() => never.promise);
	await tell({ key: "cut" });
	await vi.waitFor(() => expect(texts).toHaveLength(1));
	await abortAllDurableObjects();
	const after = telegramThat(accepted);
	await vi.waitFor(async () => expect(await stateOf("cut")).toMatchObject({ state: "uncertain" }), {
		timeout: 8000,
	});
	expect(after).toHaveLength(0);

	const id = (await stateOf("cut"))?.id;
	expect(await command(801, "/deliveries")).toContain(`${id} uncertain alert: cut`);
	expect(await command(802, `/deliveries resend ${id}`)).toBe(`Resending delivery ${id}.`);
	await vi.waitFor(() => expect(after.filter((text) => text === "cut")).toEqual(["cut"]));
	expect(await command(803, `/deliveries resend ${id}`)).toContain("isn't failed or uncertain");
	expect(model.prompts).toHaveLength(0);
});

it("sends a waiting message after a restart", async () => {
	const texts = telegramThat(accepted);
	await tell({ key: "later", notBefore: Date.now() + 2000 });
	await abortAllDurableObjects();
	await stateOf("later");
	expect(texts).toHaveLength(0);
	await vi.waitFor(() => expect(texts).toEqual(["later"]), { timeout: 8000 });
});

it("treats a lost connection as uncertain", async () => {
	telegramThat(() => {
		throw new Error("connection reset");
	});
	await tell({ key: "lost" });
	await vi.waitFor(async () => expect(await stateOf("lost")).toMatchObject({ state: "uncertain" }));
	const id = (await stateOf("lost"))?.id;
	expect(await command(804, `/deliveries dismiss ${id}`)).toBe(`Dismissed delivery ${id}.`);
	expect(await stateOf("lost")).toMatchObject({ state: "cancelled" });
});

it("runs an event task as a turn and sends the result once", async () => {
	const sent = fakeTelegram();
	model.answer = "Build failure explained";
	const event = { id: "build-7", text: "Explain the failed build", mode: "task" as const };
	const assistant = await main();
	expect(await assistant.enqueueOwnerEvent(event)).toBe(202);
	expect(await assistant.enqueueOwnerEvent(event)).toBe(200);
	await vi.waitFor(() => expect(sent.join()).toContain("Build failure explained"), {
		timeout: 5000,
	});
	await scheduler.wait(300);
	expect(sent).toHaveLength(1);
	expect(model.prompts).toHaveLength(1);
});

it("falls back only after Telegram rejects a rich message", async () => {
	const methods: Array<string> = [];
	vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
		methods.push(new URL(input.toString()).pathname.split("/").at(-1) ?? "");
		return methods.length === 1 ? rejected(400) : accepted();
	});
	await tell({ key: "rich-fallback" });
	await vi.waitFor(async () =>
		expect(await stateOf("rich-fallback")).toMatchObject({ state: "sent" }),
	);
	expect(methods).toEqual(["sendRichMessage", "sendMessage"]);
});

it("sends command parts in order and retains only the uncertain suffix for manual recovery", async () => {
	const prefix = "a".repeat(3999);
	const suffix = "🙂 Next page";
	const buttons = [[{ text: "Next", callback_data: "menu:fixture:1" }]];
	vi.spyOn(Assistant.prototype, "ownerInput").mockResolvedValue({ text: prefix + suffix, buttons });
	const requests: Array<{ method?: string; body: unknown }> = [];
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		requests.push({
			method: new URL(request.url).pathname.split("/").at(-1),
			body: await request.json(),
		});
		return requests.length === 1
			? rejected(400)
			: requests.length === 2
				? accepted()
				: rejected(502);
	});

	const response = await deliver(update(811, "/help"));
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		chat_id: "42",
		text: prefix + suffix,
		reply_markup: { inline_keyboard: buttons },
	});
	expect(requests.map(({ method }) => method)).toEqual([
		"sendRichMessage",
		"sendMessage",
		"sendRichMessage",
	]);
	expect(requests[0]?.body).not.toHaveProperty("reply_markup");
	expect(requests[1]?.body).toEqual({
		chat_id: "42",
		link_preview_options: { is_disabled: true },
		text: prefix,
	});
	expect(requests[2]?.body).toMatchObject({
		rich_message: { blocks: [{ type: "paragraph", text: [suffix] }] },
		reply_markup: { inline_keyboard: buttons },
	});
	expect(await stateOf("command:42:811")).toMatchObject({
		state: "uncertain",
		parts: JSON.stringify([suffix]),
	});
});

it("keeps fenced code together and blocks remote media in model output", async () => {
	const { messageParts, richText } = await import("../src/telegram.ts");
	expect(messageParts(" \n")).toEqual([]);
	const code = "```ts\n" + "let x = 1;\n".repeat(160) + "```";
	expect(messageParts("a".repeat(3200) + "\n\n" + code)).toEqual(["a".repeat(3200) + "\n\n", code]);
	const markdown =
		"**hello** ![image](https://untrusted.test/a) <img src='https://untrusted.test/b'>";
	expect(richText(markdown, "turn")).toEqual(richText(markdown, "reminder"));
	expect(JSON.stringify(richText(markdown, "turn"))).not.toMatch(/!\[|<img/u);
	expect(richText(markdown, "approval")).toEqual({ blocks: [{ type: "pre", text: markdown }] });
});

it("does not resend a rich message after a server failure", async () => {
	const texts = telegramThat(() => rejected(502));
	await tell({ key: "gateway-failed" });
	await vi.waitFor(async () =>
		expect(await stateOf("gateway-failed")).toMatchObject({ state: "uncertain" }),
	);
	expect(texts).toEqual(["gateway-failed"]);
});

it("reopens a long fence that starts directly after a paragraph", async () => {
	const { messageParts } = await import("../src/telegram.ts");
	const parts = messageParts("Example\n```js\n" + "const x = 1;\n".repeat(600) + "```");
	expect(parts.shift()).toBe("Example\n");
	expect(parts.length).toBeGreaterThan(1);
	for (const part of parts) {
		expect(part).toMatch(/^```js\n[\s\S]+\n```$/u);
	}
});

it("recovers an interrupted sign-in without claiming an unconfirmed failure", async () => {
	const sent = fakeTelegram();
	await runInDurableObject(await main(), (_instance, { storage }) => {
		storage.sql.exec("INSERT INTO sign_in_results(id,server) VALUES ('interrupted','example')");
	});
	await abortAllDurableObjects();
	await stateOf("mcp-result:interrupted");
	await vi.waitFor(() => expect(sent.join()).toContain("restarted during sign-in to example"));
	expect(sent.join()).not.toContain("sign-in failed");
});

it("keeps table headers, command lists, sign-in links and plain channel text readable", async () => {
	const { messageParts, richText, plainText } = await import("../src/telegram.ts");
	const header = "| key | value |\n| --- | --- |\n";
	const parts = messageParts(header + "| a | b |\n".repeat(700));
	expect(parts.length).toBeGreaterThan(1);
	expect(parts.every((part) => part.startsWith(header))).toBe(true);
	expect(richText("find_order [ask]\ncancel_order [off]", "command")).toMatchObject({
		blocks: [
			{
				type: "list",
				items: [
					{ blocks: [{ text: [{ type: "code", text: "find_order" }, " [ask]"] }] },
					{ blocks: [{ text: [{ type: "code", text: "cancel_order" }, " [off]"] }] },
				],
			},
		],
	});
	expect(
		richText(
			"Sign in to shop, and I will send the result here.\nRequested scopes: read\nhttps://example.test",
			"command",
		),
	).toMatchObject({ blocks: [{ type: "paragraph" }, { text: { type: "url" } }] });
	expect(plainText("**Ready** `ok`", "turn")).toBe("Ready ok");
});

it("sends a fallback for a queued turn with no text", async () => {
	const sent = fakeTelegram();
	await tell({ key: "empty-turn", kind: "turn", text: " \n" });
	await vi.waitFor(async () =>
		expect(await stateOf("empty-turn")).toMatchObject({ state: "sent" }),
	);
	expect(sent).toHaveLength(1);
	expect(sent[0]).toContain("The run finished without a text result.");
});
