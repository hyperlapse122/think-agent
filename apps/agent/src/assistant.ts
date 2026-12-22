import { Workspace } from "@cloudflare/computer";
import { CodemodeBackend } from "@cloudflare/computer/backends/codemode";
import { createGitClient } from "@cloudflare/computer/git";
import { createGitModule } from "@cloudflare/computer/modules/git";
import { createAITools } from "@cloudflare/computer/tools/ai-sdk";
import { Think } from "@cloudflare/think";
import type { Session, TurnConfig, TurnContext } from "@cloudflare/think";
import telegramMessenger from "@cloudflare/think/messengers/telegram";
import { createCompactFunction } from "agents/sessions";
import { webFetchTool } from "agents/webfetch/ai-sdk";
import { webSearchTool } from "agents/websearch/ai-sdk";
import { PlanRuntime } from "@h82/plans";
import type { Plan } from "@h82/plans";
import type { Schedule } from "agents";
import { planTools } from "./plans.ts";
import { generateText } from "ai";
import type { ToolSet } from "ai";
import { createCodemodeTool, directTools, namespaceSection } from "./codemode.ts";
import type { Namespace } from "./codemode.ts";
import { createExecTool } from "./exec.ts";
import { EVENT_LIMIT, EVENT_WINDOW_MS } from "./events.ts";
import type { EventReceipt, OwnerEvent } from "./events.ts";
import { extensionTool } from "./extensions.ts";
import { Operations } from "./operations.ts";
import { createModel } from "./model.ts";
import { reminderTools } from "./reminders.ts";
import type { Reminder, ReminderSchedule } from "./reminders.ts";
import { sendReminder } from "./telegram.ts";
import { MEDIA_DAILY_LIMIT, mediaNotice, prepareMedia } from "./owner-media.ts";
import type { MediaUpdate } from "./owner-media.ts";
import { Skills } from "./skills.ts";
import { memoryContext, readSecondBrain, secondBrainNamespace } from "./second-brain.ts";
import { createBrowserWebFetch } from "./web-fetch.ts";

const COMPACT_AFTER_TOKENS = 60_000;
const EVENT_RECEIPTS_KEY = "owner-event-receipts";
const PROMPT_SHAPE_KEY = "prompt-shape";

/** A block whose changes are appended to the conversation, so the cached prefix stays. */
function remindBlock(label: string, content: () => string) {
	return { label, whenChanged: "remind" as const, provider: { get: async () => content() } };
}

function today(timeZone: string) {
	const now = new Date();
	const date = now.toLocaleDateString("en-CA", { timeZone });
	const weekday = now.toLocaleDateString("en-US", { timeZone, weekday: "long" });
	return `Today is ${weekday}, ${date}, in the user's time zone (${timeZone}).`;
}

export class Assistant extends Think<Env> {
	private operations = new Operations(this.ctx.storage);

	recordWebhook(accepted: boolean) {
		this.operations.record({ kind: "webhook", outcome: accepted ? "accepted" : "failed" });
	}

	ownerStatus() {
		const text = this.operations.status();
		this.operations.record({ kind: "status" });
		return text;
	}

	// MCP tools will sit behind one gated tool, so that adding a server never
	// changes the tool list and the prompt cache survives.
	override includeMcpTools = false;
	// Shortening old tool results rewrites the cached prefix. Compaction bounds the history instead.
	override truncationStep = Number.POSITIVE_INFINITY;
	override workspace = new Workspace({
		storage: this.ctx.storage,
		git: createGitClient(),
		// Without an identity, a commit fails with an exit code that code can overlook.
		defaultGitIdentity: { name: "Assistant", email: "assistant@example.invalid" },
		backends: [
			new CodemodeBackend({
				loader: this.env.LOADER,
				modules: { "codemode:git": createGitModule() },
			}),
		],
	});
	private skills = new Skills(this.ctx.storage.kv);
	// For the context blocks. getTools() sets it on each turn, before Think reads them.
	private namespaces: Array<Namespace> = [];

	private readonly plans = new PlanRuntime(
		{
			get: (id) => this.ctx.storage.kv.get<Plan>(`background-plan:${id}`),
			save: (plan) => {
				const kv = this.ctx.storage.kv;
				this.ctx.storage.transactionSync(() => {
					kv.put(`background-plan:${plan.id}`, plan);
					if (plan.status === "active" || plan.status === "paused") {
						kv.put("active-background-plan", plan.id);
					} else if (kv.get<string>("active-background-plan") === plan.id) {
						kv.delete("active-background-plan");
					}
				});
			},
			active: () => {
				const kv = this.ctx.storage.kv;
				const id = kv.get<string>("active-background-plan");
				return id === undefined ? undefined : kv.get<Plan>(`background-plan:${id}`);
			},
			flush: () => this.ctx.storage.sync(),
		},
		async (goal, prompt) =>
			(
				await generateText({
					model: this.getModel(),
					system:
						"Perform one read-only analysis or drafting task. Return the result as text. You have no access to files, messages or external services.",
					prompt: JSON.stringify({ goal, task: prompt }),
					maxOutputTokens: 1000,
					maxRetries: 0,
					abortSignal: AbortSignal.timeout(20_000),
				})
			).text,
	);

	async advancePlan(id: string, schedule: Schedule<string>) {
		await this.plans.tick(id);
		const plan = this.plans.status(id);
		if (plan?.status !== "active" && plan?.status !== "paused") {
			await this.cancelSchedule(schedule.id);
		}
	}

	override getModel() {
		return createModel(this.env, (input, output) => this.operations.recordUsage(input, output));
	}

	override getSystemPrompt() {
		return [
			"You are the user's personal assistant. Answer briefly, in the language the user writes in.",
			"Keep documents, lists, and drafts the user wants to keep in files under /workspace.",
		].join(" ");
	}

	override configureContext() {
		// No block calls catalog(): Think reads them all at startup, where a failure would stop the object.
		const memory = this.env.SECOND_BRAIN
			? [
					remindBlock("codemode", () => namespaceSection(this.namespaces)),
					remindBlock("second_brain", () =>
						this.namespaces.map((namespace) => namespace.instructions).join("\n\n"),
					),
				]
			: [];
		return [...memory, remindBlock("date", () => today(this.env.OWNER_TIME_ZONE))];
	}

	override configureSession(session: Session) {
		return session
			.onCompaction(
				createCompactFunction({
					summarize: async (prompt) =>
						(
							await generateText({
								model: this.getModel(),
								prompt,
								maxOutputTokens: 16_000,
								maxRetries: this.env.ASSISTANT_FALLBACK_MODEL ? 0 : undefined,
							})
						).text,
				}),
			)
			.compactAfter(COMPACT_AFTER_TOKENS);
	}

	override async onStart() {
		await super.onStart();
		void this.sql`CREATE TABLE IF NOT EXISTS allowed_urls (url TEXT PRIMARY KEY)`;
		// Think keeps the system prompt it recorded with the conversation, so rebuild it once when
		// its blocks change.
		const shape = this.env.SECOND_BRAIN ? "second-brain" : "no-memory";
		if (this.ctx.storage.kv.get(PROMPT_SHAPE_KEY) !== shape) {
			await this.context.refreshSystemPrompt();
			this.ctx.storage.kv.put(PROMPT_SHAPE_KEY, shape);
		}
	}

	manageSkills(command: string) {
		return this.skills.ownerCommand(command);
	}

	private readonly processingMedia = new Set<number>();

	async handleOwnerMedia(update: MediaUpdate, request: Request): Promise<Response> {
		const id = update.update_id;
		if (this.processingMedia.has(id)) {
			return new Response(null, { status: 503 });
		}
		const kv = this.ctx.storage.kv;
		const day = Math.floor(Date.now() / 86_400_000);
		type MediaDay = { day: number; attempts?: number; ids: Array<number> };
		const recent = kv.get<MediaDay>("owner-media");
		const usage = recent?.day === day ? recent : { day, ids: [], attempts: 0 };
		if (usage.ids.includes(id)) {
			return new Response(null);
		}
		const attempts = usage.attempts ?? usage.ids.length;
		if (attempts >= MEDIA_DAILY_LIMIT) {
			return mediaNotice("Today's Telegram media limit has been reached.", this.env);
		}
		kv.put("owner-media", { ...usage, attempts: attempts + 1 });
		this.processingMedia.add(id);
		try {
			const prepared = await prepareMedia(this.env, update, request);
			const response = prepared.request ? await this.fetch(prepared.request) : prepared.response;
			if (response.ok) {
				const latest = kv.get<MediaDay>("owner-media");
				if (latest?.day === day) {
					kv.put("owner-media", { ...latest, ids: [...latest.ids, id] });
				}
			}
			return response;
		} finally {
			this.processingMedia.delete(id);
		}
	}

	allowUrls(urls: Array<string>) {
		for (const url of urls) {
			void this.sql`INSERT OR IGNORE INTO allowed_urls (url) VALUES (${url})`;
		}
	}

	getReminderTools() {
		return reminderTools(
			{
				add: (when, reminder) =>
					this.schedule(when, "deliverReminder", reminder, {
						idempotent: true,
						retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 5000 },
					}),
				list: () => this.listSchedules(),
				get: (id) => this.getScheduleById(id),
				cancel: (id) => this.cancelSchedule(id),
			},
			this.env.OWNER_TIME_ZONE,
		);
	}

	// @ts-expect-error -- Think awaits getTools(), but types it as synchronous.
	override async getTools(): Promise<ToolSet> {
		const web = this.webTools();
		// Replaces the `exec` that Think offers for the workspace.
		const own = {
			...web,
			...this.getReminderTools(),
			...planTools(this.plans, async (id) => {
				await this.scheduleEvery(30, "advancePlan", id);
			}),
			exec: createExecTool(this.workspace),
			extensions: extensionTool(web),
			skills: this.skills.tool(),
		};
		const brain = this.env.SECOND_BRAIN;
		if (!brain) {
			return own;
		}
		try {
			this.namespaces = [secondBrainNamespace(brain, await readSecondBrain(() => brain.catalog()))];
		} catch (error) {
			// Think also builds the tools to follow a conversation, where a throw drops the message
			// without a word. beforeTurn() fails a turn that has no codemode tool.
			console.error("Second Brain's catalog failed", error);
			return own;
		}
		return {
			...own,
			...directTools(this.namespaces),
			codemode: createCodemodeTool({
				tools: { ...web, ...createAITools({ workspace: this.workspace }) },
				namespaces: this.namespaces,
				kv: this.ctx.storage.kv,
			}),
		};
	}

	enqueueOwnerEvent(event: OwnerEvent) {
		return this.ctx.blockConcurrencyWhile(async () => {
			const kv = this.ctx.storage.kv;
			const now = Date.now();
			const receipts = (kv.get<Array<EventReceipt>>(EVENT_RECEIPTS_KEY) ?? []).filter(
				(receipt) => receipt.expires > now,
			);
			if (receipts.some((receipt) => receipt.id === event.id)) {
				return 200;
			}
			if (receipts.length >= EVENT_LIMIT) {
				return 429;
			}
			const expires = now + EVENT_WINDOW_MS;
			await this.schedule(1, "deliverOwnerEvent", { id: event.id, expires });
			receipts.push({ ...event, expires });
			kv.put(EVENT_RECEIPTS_KEY, receipts);
			return 202;
		});
	}

	async deliverOwnerEvent({ id, expires }: Pick<EventReceipt, "id" | "expires">) {
		const kv = this.ctx.storage.kv;
		const receipts = kv.get<Array<EventReceipt>>(EVENT_RECEIPTS_KEY) ?? [];
		const receipt = receipts.find((entry) => entry.id === id && entry.expires === expires);
		if (!receipt?.text) {
			return;
		}
		const { text } = receipt;
		delete receipt.text;
		kv.put(EVENT_RECEIPTS_KEY, receipts);
		await this.ctx.storage.sync();
		if (this.env.OWNER_EVENT_SECRET && receipt.expires > Date.now()) {
			await sendReminder(this.env, `Event: ${text}`, true);
		}
	}

	async deliverReminder(reminder: Reminder, schedule: ReminderSchedule) {
		const key = `reminder-delivery:${schedule.id}`;
		type Delivery = { time: number; retryAt?: number; claimed: boolean };
		const kv = this.ctx.storage.kv;
		const existing = kv.get<Delivery>(key);
		// Scheduler retains the original due time during retries. Skip stale jobs
		// after extended downtime and let it advance cron to the next future tick.
		if (
			(existing &&
				(existing.time > schedule.time || (existing.time === schedule.time && existing.claimed))) ||
			Date.now() - schedule.time * 1000 > 24 * 60 * 60 * 1000
		) {
			return;
		}

		if (existing?.time === schedule.time && existing.retryAt && existing.retryAt > Date.now()) {
			await scheduler.wait(existing.retryAt - Date.now());
		}
		const text =
			reminder.mode === "message"
				? reminder.text
				: (
						await generateText({
							model: this.getModel(),
							system: `Write a short standalone Telegram report for the owner. ${today(this.env.OWNER_TIME_ZONE)}`,
							prompt: reminder.text,
							maxOutputTokens: 1000,
							abortSignal: AbortSignal.timeout(20_000),
						})
					).text.trim();
		const active = await this.getScheduleById(schedule.id);
		if (!active || active.time !== schedule.time) {
			return;
		}
		const claimed = kv.get<Delivery>(key);
		if (claimed?.claimed && claimed.time >= schedule.time) {
			return;
		}
		kv.put(key, { time: schedule.time, claimed: true });
		await this.ctx.storage.sync();

		const outcome = await sendReminder(this.env, text);
		if (typeof outcome === "object") {
			if (outcome.retryAfter > 120) {
				console.warn("Scheduled delivery exceeded the retry window");
				return;
			}
			kv.put(key, {
				time: schedule.time,
				retryAt: Date.now() + outcome.retryAfter * 1000,
				claimed: false,
			});
			throw new Error("Telegram rejected scheduled delivery temporarily");
		}
	}

	private webTools() {
		const fetchPage = webFetchTool({
			source: createBrowserWebFetch({ browser: this.env.BROWSER, ai: this.env.AI }),
		});
		const search = webSearchTool({
			binding: this.env.AI,
			gateway: this.env.AI_GATEWAY_ID,
			provider: "exa",
			// Naming the alias makes a missing key fail, instead of billing AI Gateway credits.
			byokAlias: "default",
		});
		return {
			web_search: {
				...search,
				execute: async (...args: Parameters<typeof search.execute>) => {
					const result = await search.execute(...args);
					this.allowUrls(result.items.map((item) => item.url));
					return result;
				},
			},
			web_fetch: {
				...fetchPage,
				execute: async (...args: Parameters<typeof fetchPage.execute>) => {
					const [{ url }] = args;
					if (!this.sql`SELECT 1 FROM allowed_urls WHERE url = ${url}`.length) {
						throw new Error("Only exact URLs from the owner or web_search results can be fetched.");
					}
					return fetchPage.execute(...args);
				},
			},
		};
	}

	override async beforeTurn({
		tools,
		system,
		messages,
		continuation,
		abortSignal,
	}: TurnContext): Promise<TurnConfig> {
		// The agent must not answer as if it had no memory. Think tells the user nothing about a failed
		// turn, so this does.
		if (this.env.SECOND_BRAIN && !("codemode" in tools)) {
			await this.deliverNotice("Sorry, I can't reach my memory right now. Please try again.");
			throw new Error("Second Brain is unavailable");
		}
		const workspace = this.env.SECOND_BRAIN_CONTEXT_WORKSPACE;
		const last = messages.at(-1);
		const context =
			this.env.SECOND_BRAIN && workspace && !continuation && last?.role === "user"
				? await memoryContext(this.env.SECOND_BRAIN, workspace, last.content, abortSignal)
				: "";
		return {
			...(context
				? {
						instructions: `${system}

${context}`,
					}
				: null),
			maxOutputTokens: 16_000,
			maxRetries: this.env.ASSISTANT_FALLBACK_MODEL ? 0 : undefined,
			providerOptions: {
				anthropic: { effort: this.env.ASSISTANT_EFFORT, cacheControl: { type: "ephemeral" } },
			},
		};
	}

	override getMessengers() {
		return {
			telegram: telegramMessenger({
				token: this.env.TELEGRAM_BOT_TOKEN,
				userName: "think_agent",
				secretToken: this.env.TELEGRAM_WEBHOOK_SECRET,
				conversation: "self",
			}),
		};
	}
}
