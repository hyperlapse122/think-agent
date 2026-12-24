import { z } from "zod";
import { fallbackRoutes, fallbackRoutesSchema } from "./fallback-routes.ts";
import type { ModelTarget } from "./fallback-routes.ts";

const efforts = ["low", "medium", "high", "xhigh", "max"] as const;
const effortSchema = z.enum(efforts);
type Effort = z.infer<typeof effortSchema>;
const modelId = z.string().regex(/^[\w./@:-]+$/u);
const catalogProvider = z.enum(["primary", "fallback"]);
const overrideModel = z.object({ id: modelId, provider: catalogProvider });
export type ModelPick = z.infer<typeof overrideModel>;
const preferencesSchema = z.object({
	primaryRevision: z.string().optional(),
	fallbackRevision: z.string().optional(),
	resetRevision: z.string().optional(),
	primary: modelId.optional(),
	fallback: modelId.nullable().optional(),
	effort: effortSchema.nullable().optional(),
	compaction: overrideModel.optional(),
	compactionRevision: z.string().optional(),
	delegation: overrideModel.optional(),
	delegationRevision: z.string().optional(),
	monitor: overrideModel.optional(),
	monitorRevision: z.string().optional(),
	schedule: overrideModel.optional(),
	scheduleRevision: z.string().optional(),
	review: overrideModel.nullable().optional(),
	reviewRevision: z.string().optional(),
});
type Preferences = z.infer<typeof preferencesSchema>;
export const modelSelectionSchema = z.object({
	primary: z.string(),
	provider: z.literal("workers-ai").optional(),
	fallback: z.object({ id: z.string(), tools: z.boolean() }).optional(),
	fallbacks: fallbackRoutesSchema.optional(),
	effort: effortSchema.optional(),
	warnings: z.array(z.string()),
});
export type ModelSelection = z.infer<typeof modelSelectionSchema>;
export type DelegatedModelPick = { model?: unknown; effort?: unknown };
type Provider = z.infer<typeof catalogProvider>;
export const modelPurposes = {
	compaction: { label: "Compaction", requiresTools: false },
	delegation: { label: "Delegation", requiresTools: true },
	monitor: { label: "Monitor", requiresTools: true },
	schedule: { label: "Scheduled report", requiresTools: true },
	review: { label: "Skill review", requiresTools: false },
} as const;
export type ModelPurpose = keyof typeof modelPurposes;
export type BackgroundModelPurpose = Extract<ModelPurpose, "monitor" | "schedule">;
export type BackgroundModelRun = { id: string; origin: BackgroundModelPurpose };

export function isModelPurpose(value: string | undefined): value is ModelPurpose {
	return value !== undefined && Object.hasOwn(modelPurposes, value);
}
type ModelOverride = {
	selection: ModelSelection;
	revision: string;
	saved?: z.infer<typeof overrideModel>;
	warning?: string;
};
type ReviewModel = {
	selection?: ModelSelection;
	revision: string;
	saved: Preferences["review"];
	warning?: string;
};
export type TurnModels = {
	foreground: ModelSelection;
	compaction: ModelOverride;
	background?: ModelSelection;
};
type CatalogModel = { id: string; label: string; efforts?: Array<Effort>; tools?: boolean };

export function eligibleModels(models: Array<CatalogModel>, purpose: ModelPurpose) {
	return modelPurposes[purpose].requiresTools ? models.filter(({ tools }) => tools) : models;
}

type Catalog = { models: Array<CatalogModel>; unavailable: boolean };
const storageKey = "owner-model-settings";
const support = z.object({ supported: z.boolean() }).nullish();
const claudeModel = z.object({
	id: modelId,
	display_name: z.string(),
	lifecycle: z.string().optional(),
	capabilities: z
		.object({
			effort: z
				.object({
					supported: z.boolean(),
					low: support,
					medium: support,
					high: support,
					xhigh: support,
					max: support,
				})
				.nullish(),
		})
		.nullish(),
});
const claudePage = z.object({
	data: z.array(claudeModel),
	has_more: z.boolean(),
	last_id: z.string().nullish(),
});
const workerPage = z.array(
	z.object({
		name: modelId,
		task: z.object({ name: z.string() }),
		tags: z.array(z.string()).optional(),
		properties: z.array(z.object({ property_id: z.string(), value: z.unknown() })).optional(),
	}),
);

// Agents also uses the AI binding's fetch transport, which Workers types omit.
function hasFetch(binding: object): binding is Pick<Fetcher, "fetch"> {
	return "fetch" in binding && typeof binding.fetch === "function";
}

function fromClaude(model: z.infer<typeof claudeModel>): CatalogModel {
	const effort = model.capabilities?.effort;
	return {
		id: model.id,
		label: model.display_name,
		tools: true,
		efforts: effort?.supported ? efforts.filter((level) => effort[level]?.supported) : [],
	};
}

export function deploymentModels(env: Env): ModelSelection {
	const fallbacks = env.ASSISTANT_FALLBACK_ROUTES;
	return {
		primary: env.ASSISTANT_MODEL,
		fallback:
			!fallbacks && env.ASSISTANT_FALLBACK_MODEL
				? { id: env.ASSISTANT_FALLBACK_MODEL, tools: env.ASSISTANT_FALLBACK_TOOLS === "true" }
				: undefined,
		fallbacks: fallbacks ?? undefined,
		effort: effortSchema.parse(env.ASSISTANT_EFFORT),
		warnings: [],
	};
}

async function anthropic(env: Env, path: string, params?: URLSearchParams, deadline?: AbortSignal) {
	deadline?.throwIfAborted();
	const url = new URL(
		`https://workers-binding.ai/ai-gateway/gateways/${encodeURIComponent(env.AI_GATEWAY_ID)}/anthropic/v1/models${path}`,
	);
	if (params) {
		url.search = params.toString();
	}
	const binding = env.AI;
	if (!hasFetch(binding)) {
		throw new Error("The AI binding cannot fetch the Anthropic catalog");
	}
	const timeout = AbortSignal.timeout(5000);
	const response = await binding.fetch(url.toString(), {
		method: "GET",
		headers: { "anthropic-version": "2023-06-01" },
		signal: deadline ? AbortSignal.any([deadline, timeout]) : timeout,
	});
	if (!response.ok) {
		throw new Error(`Anthropic model catalog returned ${response.status}`);
	}
	return response.json();
}

export async function modelMetadataAvailable(env: Env, { provider, id }: ModelTarget) {
	if (!env.AI) {
		return false;
	}
	if (provider === "workers-ai") {
		const models = await env.AI.models({ search: id, task: "Text Generation" });
		return models.some(({ name }) => name === id);
	}
	if (!env.AI_GATEWAY_ID) {
		return false;
	}
	const model = claudeModel.parse(await anthropic(env, "/" + encodeURIComponent(id)));
	return model.lifecycle !== "retired";
}

export class ModelSettings {
	private readonly cache = new Map<Provider, { until: number; result: Promise<Catalog> }>();

	constructor(
		private kv: SyncKvStorage,
		private env: Env,
		private catalogDeadline?: AbortSignal,
	) {}

	private preferences(): Preferences {
		return preferencesSchema.catch({}).parse(this.kv.get(storageKey));
	}

	private async claudeCatalog() {
		const models = new Map<string, CatalogModel>();
		const params = new URLSearchParams({ limit: "100" });
		for (let page = 0; page < 20; page++) {
			const data = claudePage.parse(await anthropic(this.env, "", params, this.catalogDeadline));
			for (const model of data.data) {
				if (model.lifecycle !== "retired") {
					models.set(model.id, fromClaude(model));
				}
			}
			if (!data.has_more) {
				return [...models.values()];
			}
			if (!data.last_id || params.get("after_id") === data.last_id) {
				break;
			}
			params.set("after_id", data.last_id);
		}
		throw new Error("Anthropic model catalog pagination did not complete");
	}

	private async workersCatalog() {
		const models = new Map<string, CatalogModel>();
		const perPage = 50;
		for (let page = 1; page <= 20; page++) {
			this.catalogDeadline?.throwIfAborted();
			const data = workerPage.parse(
				await this.env.AI.models({ task: "Text Generation", page, per_page: perPage }),
			);
			const previous = models.size;
			for (const model of data) {
				if (model.task.name === "Text Generation" && /^@(cf|hf)\//u.test(model.name)) {
					models.set(model.name, {
						id: model.name,
						label: model.name,
						tools: model.properties?.some(
							({ property_id, value }) =>
								property_id === "function_calling" && (value === "true" || value === true),
						),
					});
				}
			}
			if (data.length < perPage) {
				return [...models.values()];
			}
			if (models.size === previous) {
				break;
			}
		}
		throw new Error("Workers AI model catalog pagination did not complete");
	}

	catalog(provider: Provider, refresh = false) {
		const cached = this.cache.get(provider);
		if (!refresh && cached && cached.until > Date.now()) {
			return cached.result;
		}
		const request = provider === "primary" ? this.claudeCatalog() : this.workersCatalog();
		const entry = {
			until: Date.now() + 5 * 60_000,
			result: request.then(
				(models): Catalog => ({ models, unavailable: false }),
				(): Catalog => {
					entry.until = Date.now() + 30_000;
					return { models: [], unavailable: true };
				},
			),
		};
		this.cache.set(provider, entry);
		return entry.result;
	}

	async resolve(prefs = this.preferences()): Promise<ModelSelection> {
		const selection = deploymentModels(this.env);
		const [primary, fallback] = await Promise.all([
			prefs.primary || prefs.effort !== undefined ? this.catalog("primary") : undefined,
			prefs.fallback ? this.catalog("fallback") : undefined,
		]);
		if (prefs.primary) {
			const model = primary?.models.find(({ id }) => id === prefs.primary);
			if (model) {
				selection.primary = model.id;
				selection.effort =
					selection.effort && model.efforts?.includes(selection.effort)
						? selection.effort
						: undefined;
			} else {
				selection.warnings.push(
					primary?.unavailable
						? "Can't reach the Anthropic model list. Using the deployment model."
						: `Model ${prefs.primary} is no longer available. Using the deployment model.`,
				);
			}
		}
		if (prefs.effort !== undefined && (!prefs.primary || prefs.primary === selection.primary)) {
			const model = await this.effortModel(selection.primary, primary);
			if (model) {
				selection.effort =
					prefs.effort && model.efforts?.includes(prefs.effort) ? prefs.effort : undefined;
			} else {
				selection.warnings.push("Can't verify the saved effort. Using deployment effort.");
			}
		}
		if (prefs.fallback === null) {
			selection.fallback = undefined;
			delete selection.fallbacks;
		} else if (prefs.fallback) {
			const model = fallback?.models.find(({ id }) => id === prefs.fallback);
			if (model) {
				selection.fallback = { id: model.id, tools: model.tools ?? false };
				delete selection.fallbacks;
			} else {
				selection.warnings.push(
					fallback?.unavailable
						? "Can't reach the Workers AI model list. Using the deployment fallback."
						: `Fallback ${prefs.fallback} is no longer available. Using the deployment fallback.`,
				);
			}
		}
		return selection;
	}

	async resolveTurn(background?: {
		origin: BackgroundModelPurpose;
		snapshot: ModelSelection | undefined;
	}): Promise<TurnModels> {
		const prefs = this.preferences();
		const foreground = this.resolve(prefs);
		const [selection, compaction, override] = await Promise.all([
			foreground,
			this.resolveOverride("compaction", prefs, foreground),
			background && !background.snapshot
				? this.resolveOverride(background.origin, prefs, foreground)
				: undefined,
		]);
		return {
			foreground: selection,
			compaction,
			background: background?.snapshot ?? override?.selection,
		};
	}

	async resolveMenu() {
		const prefs = this.preferences();
		const foreground = this.resolve(prefs);
		const [selection, compaction, delegation, monitor, schedule, review] = await Promise.all([
			foreground,
			this.resolveOverride("compaction", prefs, foreground),
			this.resolveOverride("delegation", prefs, foreground),
			this.resolveOverride("monitor", prefs, foreground),
			this.resolveOverride("schedule", prefs, foreground),
			this.resolveReview(prefs, foreground),
		]);
		return {
			selection,
			compaction,
			delegation,
			monitor,
			schedule,
			review,
			revisions: {
				primary: prefs.primaryRevision ?? "",
				fallback: prefs.fallbackRevision ?? "",
				reset: prefs.resetRevision ?? "",
			},
		};
	}

	async resolveDelegation() {
		const prefs = this.preferences();
		return (await this.resolveOverride("delegation", prefs, this.resolve(prefs))).selection;
	}

	async reportModelPick(id: string): Promise<ModelPick | undefined> {
		const provider = /^@(cf|hf)\//u.test(id) ? "fallback" : "primary";
		const parsed = overrideModel.safeParse({ id, provider });
		if (parsed.success && (await this.overrideAvailable("schedule", parsed.data, true))) {
			return parsed.data;
		}
	}

	async resolveReport(saved?: ModelPick) {
		const prefs = this.preferences();
		const [defaults, available] = await Promise.all([
			this.resolveOverride("schedule", prefs, this.resolve(prefs)),
			saved && this.overrideAvailable("schedule", saved),
		]);
		return {
			selection:
				saved && available ? this.applyOverride(saved, defaults.selection) : defaults.selection,
			source:
				saved && available
					? "Report model"
					: defaults.saved && !defaults.warning
						? "Scheduled report default"
						: "Conversation model",
			warnings: [
				...(saved && !available ? [`Report model ${saved.id} is unavailable.`] : []),
				...(saved && available
					? []
					: [defaults.warning, ...defaults.selection.warnings].filter(Boolean)),
			],
		};
	}

	private async overrideAvailable(purpose: ModelPurpose, saved: ModelPick, refresh = false) {
		const { models } = await this.catalog(saved.provider, refresh);
		return eligibleModels(models, purpose).some(({ id }) => id === saved.id);
	}

	private applyOverride(saved: ModelPick, selection: ModelSelection): ModelSelection {
		return {
			primary: saved.id,
			provider: saved.provider === "fallback" ? "workers-ai" : undefined,
			fallback: selection.fallback,
			fallbacks: selection.fallbacks,
			warnings: [],
		};
	}

	async delegationModelAvailable({ primary, provider, effort }: ModelSelection) {
		const catalog = await this.catalog(provider === "workers-ai" ? "fallback" : "primary");
		const model =
			provider === "workers-ai"
				? catalog.models.find(({ id }) => id === primary)
				: await this.effortModel(primary, catalog);
		return Boolean(model?.tools && (effort === undefined || model.efforts?.includes(effort)));
	}

	async resolveDelegatedTask(
		base: ModelSelection,
		{ model, effort }: DelegatedModelPick,
	): Promise<ModelSelection | undefined> {
		const id = modelId.safeParse(model === undefined ? base.primary : model);
		const level = effortSchema.optional().safeParse(effort);
		if (!id.success || !level.success) {
			return;
		}
		const provider =
			model === undefined ? base.provider : /^@(cf|hf)\//u.test(id.data) ? "workers-ai" : undefined;
		if (provider === "workers-ai" && level.data !== undefined) {
			return;
		}
		const catalog = await this.catalog(provider === "workers-ai" ? "fallback" : "primary");
		const candidate =
			model === undefined
				? await this.effortModel(id.data, catalog)
				: eligibleModels(catalog.models, "delegation").find(({ id: name }) => name === id.data);
		if (!candidate || (level.data !== undefined && !candidate.efforts?.includes(level.data))) {
			return;
		}
		return { ...base, primary: id.data, provider, effort: level.data, warnings: [] };
	}

	get reviewEnabled() {
		return Number(this.env.SKILL_REVIEW_TOKEN_BUDGET) > 0;
	}

	async resolveReview(
		prefs = this.preferences(),
		foreground?: Promise<ModelSelection>,
	): Promise<ReviewModel> {
		const saved = prefs.review;
		const revision = prefs.reviewRevision ?? "";
		if (saved === null) {
			return { saved, revision };
		}
		if (saved === undefined) {
			const { primary, provider } = await (foreground ?? this.resolve(prefs));
			return { saved, revision, selection: { primary, provider, warnings: [] } };
		}
		const { models } = await this.catalog(saved.provider);
		if (!models.some(({ id }) => id === saved.id)) {
			return { saved, revision, warning: "unavailable, reviews paused" };
		}
		return {
			saved,
			revision,
			selection: {
				primary: saved.id,
				provider: saved.provider === "fallback" ? "workers-ai" : undefined,
				warnings: [],
			},
		};
	}

	describeReview({ saved, warning }: ReviewModel) {
		if (saved === null) {
			return "Skill review: Off";
		}
		const label = saved
			? warning
				? `${saved.id} (${warning})`
				: this.priceLabel(saved.id)
			: "Follow the conversation model";
		return `Skill review: ${label}${this.reviewEnabled ? "" : " (disabled by deployment budget)"}`;
	}

	private async resolveOverride(
		purpose: Exclude<ModelPurpose, "review">,
		prefs: Preferences,
		foreground: Promise<ModelSelection>,
	): Promise<ModelOverride> {
		const saved = prefs[purpose];
		const [selection, available] = await Promise.all([
			foreground,
			saved && this.overrideAvailable(purpose, saved),
		]);
		const revision = prefs[`${purpose}Revision`] ?? "";
		if (!saved) {
			return { selection, revision };
		}
		if (available) {
			return {
				revision,
				saved,
				selection: this.applyOverride(saved, selection),
			};
		}
		const { label } = modelPurposes[purpose];
		return {
			selection,
			revision,
			saved,
			warning: `${label} model ${saved.id} is unavailable. Using the conversation model for ${label.toLowerCase()}.`,
		};
	}

	async changeOverride(
		purpose: ModelPurpose,
		value: string,
		provider: string | undefined,
		revision: string | undefined,
	) {
		const label = modelPurposes[purpose].label.toLowerCase();
		const off = purpose === "review" && value === "off";
		const saved =
			value === "default" || off ? undefined : overrideModel.safeParse({ id: value, provider });
		if (saved) {
			if (!saved.success || !(await this.overrideAvailable(purpose, saved.data))) {
				return `That ${label} model is unavailable. Open /model to choose again.`;
			}
		}
		const prefs = this.preferences();
		const revisionKey = `${purpose}Revision` as const;
		if (revision !== (prefs[revisionKey] ?? "")) {
			return `The ${label} setting has changed. Open /model to choose again.`;
		}
		this.kv.put(storageKey, {
			...prefs,
			[purpose]: off ? null : saved?.data,
			[revisionKey]: crypto.randomUUID(),
			resetRevision: crypto.randomUUID(),
		});
	}

	private async effortModel(id: string, catalog?: Catalog) {
		if (!catalog || catalog.unavailable) {
			return;
		}
		const listed = catalog.models.find((model) => model.id === id);
		if (listed) {
			return listed;
		}
		// The deployment ID can be an alias absent from the paginated model list.
		try {
			const model = claudeModel.parse(
				await anthropic(this.env, "/" + encodeURIComponent(id), undefined, this.catalogDeadline),
			);
			return model.lifecycle === "retired" ? undefined : fromClaude(model);
		} catch {
			return undefined;
		}
	}

	async effortOptions(selection: ModelSelection) {
		return this.effortModel(selection.primary, await this.catalog("primary"));
	}

	async change(
		action: string,
		value: string,
		revision: string | undefined,
		primaryId?: string,
	): Promise<string | undefined> {
		const stale = "Model settings have changed. Open /model to choose again.";
		if (action === "reset") {
			if (revision !== (this.preferences().resetRevision ?? "")) {
				return stale;
			}
			const next = crypto.randomUUID();
			this.kv.put(storageKey, {
				resetRevision: next,
				primaryRevision: next,
				fallbackRevision: next,
				compactionRevision: next,
				delegationRevision: next,
				monitorRevision: next,
				scheduleRevision: next,
				reviewRevision: next,
			});
			return;
		}
		let patch: Preferences;
		if (action === "primary" || action === "fallback") {
			const off = action === "fallback" && value === "off";
			if (value !== "default" && !off) {
				const { models, unavailable } = await this.catalog(action);
				if (unavailable || !models.some(({ id }) => id === value)) {
					return "That model is unavailable. Open /model to choose again.";
				}
			}
			const id = value === "default" ? undefined : value;
			patch =
				action === "primary" ? { primary: id, effort: undefined } : { fallback: off ? null : id };
		} else if (action === "effort") {
			const before = this.preferences();
			const selection = await this.resolve(before);
			const model = await this.effortOptions(selection);
			const level = effortSchema.safeParse(value);
			if (
				selection.primary !== primaryId ||
				(before.primary !== undefined && before.primary !== selection.primary) ||
				!model ||
				(value !== "auto" && (!level.success || !model.efforts?.includes(level.data)))
			) {
				return "That effort is unavailable. Open /model to choose again.";
			}
			patch = { effort: level.success ? level.data : null };
		} else {
			return "Open /model to change model settings.";
		}
		const key = action === "fallback" ? "fallbackRevision" : "primaryRevision";
		const current = this.preferences();
		if (revision !== (current[key] ?? "")) {
			return stale;
		}
		const next = crypto.randomUUID();
		this.kv.put(storageKey, { ...current, ...patch, [key]: next, resetRevision: next });
	}

	priceLabel(id: string) {
		return Object.hasOwn(this.env.MODEL_PRICES, id) ? id : `${id} (price unavailable)`;
	}

	describe(selection: ModelSelection) {
		const routes = fallbackRoutes(this.env, selection).map(({ id }) => this.priceLabel(id));
		return [
			`Model: ${this.priceLabel(selection.primary)}`,
			`Fallback: ${routes.join(" → ") || "Off"}`,
			`Effort: ${selection.effort ?? "Model default"}`,
			...selection.warnings,
		].join("\n");
	}
}

export function modelOptions(selection: ModelSelection) {
	const hasFallback = selection.fallbacks ? selection.fallbacks.length > 0 : !!selection.fallback;
	return {
		maxRetries: hasFallback ? 0 : undefined,
		providerOptions:
			selection.provider === "workers-ai"
				? undefined
				: {
						anthropic: {
							...(selection.effort !== undefined && { effort: selection.effort }),
							cacheControl: { type: "ephemeral" },
						},
					},
	};
}
