import { planLimits } from "@h82/plans";
import type { PlanRuntime } from "@h82/plans";
import { tool } from "ai";
import { z } from "zod";

const id = z.string().min(1).max(200);
const prompt = z.string().trim().min(1).max(planLimits.input);
const tasks = z.array(prompt).min(1).max(planLimits.tasks);

export function planTools(runtime: PlanRuntime, schedule: (id: string) => Promise<void>) {
	return {
		start_plan: tool({
			description:
				"Start a background plan only at the owner's explicit request. Break the goal into independent analysis or drafting tasks. Each task sees only the goal and its prompt. Workers have no tools or conversation history. Check results with plan_status.",
			inputSchema: z.object({ goal: prompt, tasks }),
			execute: async ({ goal, tasks: prompts }, { toolCallId }) => {
				const existing = runtime.status(toolCallId);
				if (existing) {
					return existing;
				}
				if (runtime.status()) {
					return { error: "An active or paused plan already exists." };
				}
				await schedule(toolCallId);
				return runtime.start(toolCallId, goal, prompts);
			},
		}),
		replan: tool({
			description:
				"Replace unfinished tasks in an active or paused plan with independent read-only tasks. Completed checkpoints and the original call budget carry forward.",
			inputSchema: z.object({ id, tasks }),
			execute: ({ id, tasks: prompts }) => runtime.replan(id, prompts),
		}),
		plan_status: tool({
			description:
				"Read a background plan's status and saved results. Omit the ID for the active or paused plan.",
			inputSchema: z.object({ id: id.optional() }),
			execute: ({ id }) => runtime.status(id) ?? { error: "Plan not found." },
		}),
		control_plan: tool({
			description:
				"Pause, resume, or cancel a background plan at the owner's direction. Pause prevents new calls while in-flight tasks may finish.",
			inputSchema: z.object({ id, action: z.enum(["pause", "resume", "cancel"]) }),
			execute: ({ id, action }) => runtime.control(id, action),
		}),
	};
}
