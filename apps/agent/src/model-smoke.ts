import { DurableObject } from "cloudflare:workers";
import { fallbackRoutes } from "./fallback-routes.ts";
import { JobHistory } from "./job-history.ts";
import { Menus } from "./menus.ts";
import { deploymentModels, ModelSettings } from "./model-settings.ts";
import type { ModelSelection } from "./model-settings.ts";
import { manualReminderOccurrence, ReminderState } from "./reminders.ts";
import { Runs } from "./runs.ts";
import type { Reply } from "./telegram.ts";

const CATALOG_TIMEOUT_MS = 8000;
const CLEANUP_DELAY_MS = 60_000;
const origin = "https://fixture.invalid";
const resetLabel = "Restore deployment defaults";

export const modelStages = [
	"release",
	"storage",
	"catalog",
	"primary",
	"fallback",
	"effort",
	"reopen",
	"stale-reset",
	"reset",
	"report-routing",
	"cleanup",
] as const;
type ModelStage = (typeof modelStages)[number];

function requireCheck(condition: unknown): asserts condition {
	if (!condition) {
		throw new Error("Model smoke assertion failed");
	}
}

function manualReportRun(id: string, request: number) {
	return `schedule:${manualReminderOccurrence(id, request)}`;
}

function buttons(reply: Reply | undefined) {
	return typeof reply === "object" ? reply.buttons.flat() : [];
}

function text(reply: Reply | undefined) {
	return typeof reply === "object" ? reply.text : reply;
}

function callback(reply: Reply | undefined, label: string) {
	const matches = buttons(reply).filter((button) => button.text === label);
	requireCheck(matches.length === 1 && matches[0]?.callback_data.startsWith("menu:"));
	return matches[0].callback_data;
}

async function pickModel(menus: Menus, reply: Reply | undefined, label: string, choices: number) {
	for (let page = 0; page <= Math.ceil(choices / 8); page++) {
		if (buttons(reply).some((button) => button.text === label)) {
			return menus.press(callback(reply, label), origin);
		}
		reply = await menus.press(callback(reply, "Next"), origin);
	}
	throw new Error("Model choice missing from menu");
}

async function exerciseModels(
	storage: DurableObjectStorage,
	env: Env,
	enter: (stage: ModelStage) => void,
) {
	enter("catalog");
	const deadline = new AbortController();
	const models = new ModelSettings(storage.kv, env, deadline.signal);
	const catalogs = await Promise.race([
		Promise.all([models.catalog("primary"), models.catalog("fallback")]),
		scheduler.wait(CATALOG_TIMEOUT_MS, { signal: deadline.signal }),
	]).finally(() => deadline.abort());
	requireCheck(catalogs);
	const [anthropic, workers] = catalogs;
	requireCheck(!anthropic.unavailable && !workers.unavailable);
	const defaults = deploymentModels(env);
	const configured = fallbackRoutes(env, defaults);
	const primary = anthropic.models.find(
		({ id, efforts }) =>
			id !== defaults.primary && efforts?.some((effort) => effort !== defaults.effort),
	);
	const fallback = workers.models.find(
		({ id, tools }) => tools && !configured.some((route) => route.id === id),
	);
	const effort = primary?.efforts?.find((level) => level !== defaults.effort);
	requireCheck(primary && fallback && effort);

	const menus = new Menus(storage.sql, { models });
	menus.setUp();
	const open = () => menus.input("/model", origin, crypto.randomUUID());
	const initial = await open();
	const staleReset = callback(initial, resetLabel);
	const primaryMenu = await open();

	enter("primary");
	const pickedPrimary = await pickModel(
		menus,
		await menus.press(callback(primaryMenu, "Choose model"), origin),
		primary.label.slice(0, 100).toWellFormed(),
		anthropic.models.length,
	);
	requireCheck(text(pickedPrimary)?.includes(`Model: ${models.priceLabel(primary.id)}\n`));

	enter("fallback");
	const pickedFallback = await pickModel(
		menus,
		await menus.press(callback(pickedPrimary, "Choose fallback"), origin),
		fallback.label.slice(0, 100).toWellFormed(),
		workers.models.length,
	);
	requireCheck(text(pickedFallback)?.includes(`Fallback: ${models.priceLabel(fallback.id)}\n`));

	enter("effort");
	const efforts = await menus.press(callback(pickedFallback, "Choose effort"), origin);
	const labels = buttons(efforts)
		.map(({ text: label }) => label.replace(/^✓ /u, ""))
		.filter((label) => label !== "Back");
	requireCheck(
		JSON.stringify(labels) === JSON.stringify(["Model default", ...(primary.efforts ?? [])]),
	);
	const pickedEffort = await menus.press(callback(efforts, effort), origin);
	requireCheck(text(pickedEffort)?.includes(`Effort: ${effort}\n`));

	const checkSelection = async () => {
		const { foreground } = await models.resolveTurn();
		const routes = fallbackRoutes(env, foreground);
		requireCheck(
			foreground.primary === primary.id &&
				foreground.effort === effort &&
				foreground.warnings.length === 0 &&
				routes.length === 1 &&
				routes[0]?.provider === "workers-ai" &&
				routes[0].id === fallback.id &&
				routes[0].tools,
		);
	};

	enter("reopen");
	const reopened = new Menus(storage.sql, { models });
	const settings = await reopened.input("/model", origin, crypto.randomUUID());
	requireCheck(
		text(settings)?.startsWith(
			`Model: ${models.priceLabel(primary.id)}\nFallback: ${models.priceLabel(fallback.id)}\nEffort: ${effort}\n`,
		),
	);
	await checkSelection();

	enter("stale-reset");
	const rejected = await reopened.press(staleReset, origin);
	requireCheck(text(rejected) === "Model settings have changed. Open /model to choose again.");
	await checkSelection();

	enter("reset");
	const reset = await reopened.press(callback(settings, resetLabel), origin);
	requireCheck(text(reset)?.startsWith(models.describe(defaults) + "\n"));
	requireCheck(
		JSON.stringify((await models.resolveTurn()).foreground) === JSON.stringify(defaults),
	);

	enter("report-routing");
	await exerciseReportRouting(storage, models, primary.id, fallback.id);
}

async function exerciseReportRouting(
	storage: DurableObjectStorage,
	models: ModelSettings,
	defaultId: string,
	reportModelId: string,
) {
	const reportId = "fixture-report";
	const siblingId = "fixture-sibling";
	const report = { mode: "report", text: "Count the parcels." } as const;
	const requested = Date.now();
	const reminders = new ReminderState(storage, "UTC");
	const openRuns = () => new Runs(storage, { run: 100, day: 100 }, {}, "UTC");
	const runs = openRuns();
	const jobs = new JobHistory(storage.sql, runs);
	reminders.setUp();
	runs.setUp();
	jobs.setUp();

	requireCheck((await models.resolveReport()).source === "Conversation model");
	const { schedule } = await models.resolveMenu();
	requireCheck(
		(await models.changeOverride("schedule", defaultId, "primary", schedule.revision)) ===
			undefined,
	);
	reminders.setReportModel(reportId, { id: reportModelId, provider: "fallback" });

	const queue = async (state: ReminderState, id: string, request: number) => {
		const resolved = await models.resolveReport(state.reportModel(id));
		storage.transactionSync(() => {
			jobs.queueManual(id, request, requested, report, state);
			runs.snapshotReportModel(manualReportRun(id, request), resolved.selection);
		});
		return resolved;
	};

	const selected = await queue(reminders, reportId, 1);
	requireCheck(
		selected.source === "Report model" &&
			selected.selection.primary === reportModelId &&
			selected.selection.provider === "workers-ai" &&
			selected.warnings.length === 0,
	);
	const sibling = await queue(reminders, siblingId, 2);
	requireCheck(
		sibling.source === "Scheduled report default" &&
			sibling.selection.primary === defaultId &&
			sibling.selection.provider === undefined &&
			sibling.warnings.length === 0,
	);

	reminders.setReportModel(reportId);
	const reopened = new ReminderState(storage, "UTC");
	const reopenedRuns = openRuns();
	const reopenedJobs = new JobHistory(storage.sql, reopenedRuns);
	const dispatch = async (id: string, request: number, expected: ModelSelection) => {
		let submitted = false;
		await reopenedJobs.dispatchManual(request, {
			message: async () => {
				throw new Error("Unexpected literal reminder");
			},
			report: async (_, run, _text, { origin }) => {
				requireCheck(run === manualReportRun(id, request));
				const snapshot = reopenedRuns.queuedReportModel(run);
				requireCheck(snapshot);
				const { background } = await models.resolveTurn({ origin, snapshot });
				requireCheck(JSON.stringify(background) === JSON.stringify(expected));
				submitted = true;
			},
		});
		requireCheck(submitted && reopenedJobs.manualRun(request)?.payload === null);
	};

	requireCheck(reopened.reportModel(reportId) === undefined);
	await dispatch(reportId, 1, selected.selection);
	await dispatch(siblingId, 2, sibling.selection);
	const future = await queue(reopened, reportId, 3);
	requireCheck(future.source === "Scheduled report default");
	await dispatch(reportId, 3, sibling.selection);
}

export class ModelSmoke extends DurableObject<Env> {
	smokeRelease() {
		return this.env.RELEASE_SHA;
	}

	async run(release: string): Promise<true | ModelStage> {
		if (!release || release !== this.env.RELEASE_SHA) {
			return "release";
		}
		return this.ctx.blockConcurrencyWhile(async () => {
			const { storage } = this.ctx;
			let stage: ModelStage = "storage";
			try {
				await storage.deleteAll();
				await storage.setAlarm(Date.now() + CLEANUP_DELAY_MS);
				try {
					await exerciseModels(storage, this.env, (next) => {
						stage = next;
					});
					return true;
				} catch {
					return stage;
				} finally {
					stage = "cleanup";
					await storage.deleteAll();
					await storage.deleteAlarm();
				}
			} catch {
				return stage;
			}
		});
	}

	async alarm() {
		await this.ctx.blockConcurrencyWhile(() => this.ctx.storage.deleteAll());
	}
}
