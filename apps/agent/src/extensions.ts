import { forAISDKTools } from "@cloudflare/computer/tools/ai-sdk";
import { asSchema, tool } from "ai";
import type { ToolSet } from "ai";
import { z } from "zod";

interface Plugin {
	name: string;
	description: string;
	actions: Readonly<Record<string, string>>;
}

// Manifests select individual capabilities supplied by the host.
const plugins: ReadonlyArray<Plugin> = [
	{
		name: "research",
		description: "Find public sources and open results or owner-supplied URLs.",
		actions: { search: "web_search", read: "web_fetch" },
	},
];

export function extensionTool(capabilities: ToolSet) {
	const grants = new Map(
		plugins.flatMap(({ name, actions }) =>
			Object.entries(actions).flatMap(([action, capability]) => {
				const offered = Object.hasOwn(capabilities, capability) && capabilities[capability];
				if (!offered) {
					return [];
				}
				const [binding] = forAISDKTools({ [capability]: offered })();
				const id: string = `${name}.${action}`;
				return binding ? [[id, { binding, offered }] as const] : [];
			}),
		),
	);
	return tool({
		description: "Discover available plugin actions and their input schemas, or invoke one action.",
		inputSchema: z.object({
			request: z.union([
				z.object({ operation: z.literal("discover") }),
				z.object({
					operation: z.literal("invoke"),
					action: z.string(),
					input: z.record(z.string(), z.json()),
				}),
			]),
		}),
		execute: async ({ request }, { abortSignal }) => {
			if (request.operation === "discover") {
				const catalog = await Promise.all(
					plugins.map(async ({ name, description, actions }) => {
						const available = await Promise.all(
							Object.keys(actions).map(async (action) => {
								const id = `${name}.${action}`;
								const grant = grants.get(id);
								return grant
									? {
											id,
											description: grant.offered.description,
											inputSchema: await asSchema(grant.offered.inputSchema).jsonSchema,
										}
									: undefined;
							}),
						);
						return {
							name,
							description,
							actions: available.filter((action) => action !== undefined),
						};
					}),
				);
				return catalog.filter(({ actions }) => actions.length > 0);
			}
			const grant = grants.get(request.action);
			if (!grant) {
				throw new Error("Unknown or unavailable plugin action.");
			}
			const timeout = AbortSignal.timeout(20_000);
			const signal = abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;
			// The adapter only reads the signal.
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion
			const result = await grant.binding.call(request.input, { signal } as Parameters<
				typeof grant.binding.call
			>[1]);
			if (result.isError) {
				throw new Error(result.text);
			}
			return result.text;
		},
	});
}
