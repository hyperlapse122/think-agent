import { jsonSchema, tool } from "ai";
import type { JSONSchema7 } from "ai";
import type { Namespace } from "./codemode.ts";

const NAMESPACE = "second_brain";

/** The RPC methods of Second Brain's `ThinkAgentEntrypoint`. */
export interface SecondBrain {
	catalog(): Promise<{
		instructions: string;
		tools: Array<{ name: string; description: string; inputSchema: JSONSchema7 }>;
	}>;
	call(name: string, input: unknown): Promise<{ text: string; isError?: true }>;
}

// The generated type knows the binding only as a Fetcher.
declare global {
	namespace Cloudflare {
		interface Env {
			SECOND_BRAIN?: Fetcher & SecondBrain;
		}
	}
}

export function secondBrainNamespace(
	brain: SecondBrain,
	catalog: Awaited<ReturnType<SecondBrain["catalog"]>>,
): Namespace {
	return {
		name: NAMESPACE,
		instructions: catalog.instructions,
		exposure: "codemode",
		// The tools that Second Brain itself marks as always loaded.
		toolExposure: {
			recall: "direct",
			get: "direct",
			remember: "direct",
			brief: "direct",
			list_containers: "direct",
		},
		tools: Object.fromEntries(
			catalog.tools.map(({ name, description, inputSchema }) => [
				`${NAMESPACE}__${name}`,
				tool({
					description,
					inputSchema: jsonSchema(inputSchema),
					execute: async (input) => {
						const { text, isError } = await brain.call(name, input);
						if (isError) {
							throw new Error(text);
						}
						return text;
					},
				}),
			]),
		),
	};
}
