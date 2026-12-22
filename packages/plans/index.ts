export const planLimits = { tasks: 6, calls: 12, parallel: 2, input: 4000, output: 6000 };

type Task = {
  id: string;
  prompt: string;
} & (
  | { status: "pending" | "running" | "failed" | "superseded" }
  | { status: "completed"; result: string }
);

export type Plan = {
  id: string;
  goal: string;
  status: "active" | "paused" | "cancelled" | "completed" | "failed";
  calls: number;
  tasks: Array<Task>;
};

export type PlanStore = {
  get(id: string): Plan | undefined;
  save(plan: Plan): void;
  active(): Plan | undefined;
  flush(): Promise<void>;
};

function pending(prompts: Array<string>): Array<Task> {
  return prompts.map((prompt) => ({ id: crypto.randomUUID(), prompt, status: "pending" }));
}

export class PlanRuntime {
  private busy = false;

  constructor(
    private readonly store: PlanStore,
    private readonly run: (goal: string, prompt: string) => Promise<string>,
  ) {}

  status(id?: string) {
    return id === undefined ? this.store.active() : this.store.get(id);
  }

  start(id: string, goal: string, prompts: Array<string>) {
    const existing = this.store.get(id);
    if (existing) return existing;
    if (this.store.active()) return { error: "An active or paused plan already exists." };
    const plan: Plan = { id, goal, status: "active", calls: 0, tasks: pending(prompts) };
    this.store.save(plan);
    return plan;
  }

  control(id: string, action: "pause" | "resume" | "cancel") {
    const plan = this.store.get(id);
    if (!plan) return { error: "Plan not found." };
    if (plan.status !== "active" && plan.status !== "paused") return plan;
    plan.status = action === "pause" ? "paused" : action === "resume" ? "active" : "cancelled";
    this.store.save(plan);
    return plan;
  }

  replan(id: string, prompts: Array<string>) {
    const plan = this.store.get(id);
    if (!plan || (plan.status !== "active" && plan.status !== "paused")) {
      return { error: "Only active or paused plans can be revised." };
    }
    if (plan.calls + prompts.length > planLimits.calls) {
      return { error: "Replacement tasks exceed the remaining call budget." };
    }
    plan.tasks = [
      ...plan.tasks.flatMap((task): Array<Task> => {
        if (task.status === "pending") return [];
        if (task.status === "running" || task.status === "failed") {
          return [{ ...task, status: "superseded" }];
        }
        return [task];
      }),
      ...pending(prompts),
    ];
    this.store.save(plan);
    return plan;
  }

  private finalize(plan: Plan) {
    if (plan.tasks.some((task) => task.status === "running")) return false;
    const unfinished = plan.tasks.some((task) => task.status === "pending");
    if (unfinished && plan.calls < planLimits.calls) return false;
    plan.status = unfinished || plan.tasks.some((task) => task.status === "failed")
      ? "failed"
      : "completed";
    return true;
  }

  async tick(id: string) {
    if (this.busy) return;
    const plan = this.store.get(id);
    if (!plan || (plan.status !== "active" && plan.status !== "paused")) return;
    // A persisted running task without a live tick was interrupted. Its prior
    // reservation stays charged even if the provider never received the request.
    for (const task of plan.tasks) {
      if (task.status === "running") task.status = "pending";
    }
    if (this.finalize(plan)) {
      this.store.save(plan);
      return;
    }
    if (plan.status === "paused") return;
    const batch = plan.tasks
      .filter((task) => task.status === "pending")
      .slice(0, Math.min(planLimits.parallel, planLimits.calls - plan.calls));
    this.busy = true;
    try {
      for (const task of batch) task.status = "running";
      plan.calls += batch.length;
      this.store.save(plan);
      await this.store.flush();
      const outcomes = await Promise.allSettled(
        batch.map(async (task) => {
          const current = this.store.get(id);
          if (
            current?.status !== "active" ||
            !current.tasks.some((item) => item.id === task.id && item.status === "running")
          )
            return;
          let checkpoint: Task;
          try {
            const result = (await this.run(plan.goal, task.prompt)).trim();
            checkpoint = result
              ? { ...task, status: "completed", result: result.slice(0, planLimits.output) }
              : { ...task, status: "failed" };
          } catch {
            checkpoint = { ...task, status: "failed" };
          }
          const latest = this.store.get(id);
          if (!latest || latest.status === "cancelled") return;
          const index = latest.tasks.findIndex(
            (item) => item.id === task.id && item.status === "running",
          );
          if (index < 0) return;
          latest.tasks[index] = checkpoint;
          this.finalize(latest);
          this.store.save(latest);
        }),
      );
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") throw outcome.reason;
      }
    } finally {
      this.busy = false;
    }
  }
}
