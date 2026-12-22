# ADR 2. Keep plain pnpm for workspace checks

Status: accepted, 2026-12-23. [Issue 31](https://github.com/hyperlapse122/think-agent/issues/31).

## Decision

Do not adopt Turborepo. Keep the pnpm scripts for local checks and CI.

The app's Worker tests take about 220 of the 240 seconds of checks. They depend on
every package and on the shared configs, so any code edit runs them again with either
tool. Turborepo saves time only when no input changed.

## Results

Each cell is the median of three runs on separate GitHub `ubuntu-latest` runners with 4 CPUs,
with the range in parentheses. The checks are layout, format, lint, types, package and app
tests, and builds. Turborepo 2.11.17 used its local cache. Installation is not included.

|Scenario|pnpm, seconds|Turborepo, seconds|Tasks from cache|
|---|---|---|---|
|Cold|246 (231–250)|248 (240–250)|0 of 12|
|Repeat without changes|226 (220–226)|0.1 (0.1–0.1)|12 of 12|
|App edit|236 (219–238)|226 (222–239)|7 of 12|
|Edit in `packages/plans`|245 (243–246)|218 (218–222)|4 of 12|
|Edit in the shared Vite config|240 (239–243)|226 (224–240)|1 of 12|

Runs of the same scenario differ by up to 20 seconds. Without the tests, the cached tasks
can save at most a few seconds: on a 24-CPU workstation, one run each of the remaining
checks took 2.8 to 3.9 seconds with pnpm and 1.8 to 3.1 seconds with Turborepo after an
edit or from cold. So the larger gaps in the table are mostly variation between runners.

[Benchmark run](https://github.com/hyperlapse122/think-agent/actions/runs/51129501239).

## Correctness

- All 30 runs produced identical package and Worker files, including files restored from cache.
- An edit to a package or shared config reran every task that depends on it.
- With `GITHUB_SHA` and the binding settings listed under `env`, a new value rebuilt the
  Worker. With `GITHUB_SHA` missing from that list, a build with a new SHA restored a Worker
  that carried an older release identifier. The deploy smoke test would reject it after
  Terraform had applied it. Each new build setting would need an entry in `turbo.json`.
- A test value in `TELEGRAM_BOT_TOKEN` did not reach any cache archive.
- The prototype keeps one Vitest process per suite and has no Terraform or deployment task.

## Caching in CI

Every CI job starts on a new runner, so the local cache is empty unless a workflow restores it.

A remote cache could skip the tests on `main` when the pull request already ran them on the
same files. Production would then depend on results written by a pull request run. That needs
a cache credential in pull request jobs, or a separate cache that only `main` writes, which
removes this saving. No remote cache was tested.

[Vercel Remote Cache](https://vercel.com/docs/monorepos/remote-caching) is free on all plans
within fair use limits and deletes artifacts after 7 days. Self-hosting adds a service to run.

## When to reconsider

- A second app or a slow package suite appears, so that a typical edit leaves most of the
  test time in cache.
- Package builds and static checks grow from seconds to minutes.

To shorten CI before then, run the app test suites in parallel jobs. That also helps when
code changed.

If the decision changes, start with package builds and tests on developer machines, then add
CI checks without a remote cache. Keep `infra/deploy.sh` on `pnpm build` throughout. To roll
back, delete `turbo.json` and the dependency. The pnpm scripts keep working.

## Reproduce

[`turbo.json`](turborepo/turbo.json) is the prototype. The benchmark script clones a revision
into a temporary directory, applies the prototype there and prints one JSON line. Its
`artifacts` value is a hash of the built files.

```sh
node docs/adr/turborepo/benchmark.mjs pnpm cold
node docs/adr/turborepo/benchmark.mjs turbo package
SKIP_TESTS=1 node docs/adr/turborepo/benchmark.mjs turbo app
```

Tools are `pnpm` and `turbo`. Scenarios are `cold`, `warm`, `app`, `package` and `config`.
