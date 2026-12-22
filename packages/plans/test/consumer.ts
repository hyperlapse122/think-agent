import { PlanRuntime, planLimits } from "@h82/plans";
import type { Plan, PlanStore } from "@h82/plans";
// @ts-expect-error Internal files are not exported.
import type {} from "@h82/plans/src/index.ts";

function expect(actual: unknown, expected: unknown) {
	const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
	if (left !== right) {
		throw new Error("Expected " + right + ", got " + left);
	}
}

const plans = new Map<string, Plan>();
const store: PlanStore = {
	get: (id) => plans.get(id),
	save: (plan) => {
		plans.set(plan.id, plan);
	},
	active: () => [...plans.values()].find((plan) => plan.status === "active"),
	flush: () => Promise.resolve(),
};
const runtime = new PlanRuntime(store, async (goal, prompt) => goal + ": " + prompt);

runtime.start("plan", "goal", ["a", "b", "c"]);
runtime.control("plan", "pause");
await runtime.tick("plan");
expect(runtime.status("plan")?.calls, 0);

runtime.control("plan", "resume");
await runtime.tick("plan");
expect(runtime.status()?.calls, planLimits.parallel);

runtime.replan("plan", ["d"]);
await runtime.tick("plan");
const done = runtime.status("plan");
expect(done?.status, "completed");
expect(
	done?.tasks.map((task) => task.status === "completed" && task.result),
	["goal: a", "goal: b", "goal: d"],
);
