# Personal agent release

Baseline 40bb6b8. The Worker accepts a secret-bearing Telegram POST, filters private owner
messages, grants exact links from text or captions and forwards the original body to
Assistant/main. Think owns conversation self, streaming and compaction at 60k tokens.
Anthropic runs via AI Gateway. Search grants fetch rights. Second Brain runs through
codemode and a configured memory outage stops the turn. Keep these regression cases in
the Worker suite. Terraform consumes the built Worker.

## Release plan and feature matrix

The row numbers identify planned work, not GitHub PR numbers. See
[stack 15](https://github.com/hyperlapse122/think-agent/stack/15) for the
actual order and the [Hermes](hermes.md) and [OpenClaw](openclaw.md)
inventories for source evidence. Targets below are acceptance criteria.

|Stage|Baseline|Target and acceptance test|Depends on|
|---|---|---|---|
|1|Inline Telegram policy|Channel contract, boundary checks, reject groups and preserve owner route|base|
|2|Single model|Capability-aware routes, bounded transient retry before output, usage ledger and budget tests|base|
|3|Think turn|Durable plans, bounded parallel children, cancel and resume after restart without repeating results|2|
|4|Manual memory tools|Scoped recall, feedback proposals, approval and undo with fake MCP and isolated live note|base|
|5|Fixed tools|Permission-filtered extensions and skills, sandbox and file quota tests|base|
|6|Telegram text and media|Attachment and voice adapters, approval callbacks and sender isolation|1|
|7|Inbound webhook|Scheduled and event tasks, replay tests and cancellation|3|
|8|Worker logs|Redacted traces, operator controls, evaluations and recovery drill|3,5,7|
|9|App-only checks|Integrated fixtures, package checks, operator and extension guides|all|

Prioritize access and storage invariants before autonomous writes. Keep paid routes
opt-in. Use existing Think and Agents scheduling where possible. Cloudflare [alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)
can repeat. Persist operation IDs and reconcile uncertain external sends before retry.

## ADR 1. Keep storage ownership in the Worker

Pure policy accepts typed inputs and returns decisions. Adapters validate wire data and
hold credentials. Keep durable execution in Assistant to avoid moving conversation data.
Second Brain remains the sole long-term knowledge store.

```mermaid
graph TD
  Worker[apps/agent] --> Channels[packages/channels]
  Worker --> Plans[packages/plans]
  Worker --> Models[packages/models]
  Worker --> Think[Think and Agents]
  Worker --> Brain[Second Brain service binding]
  Worker --> Plugins[Local extension registry]
  Models --> SDK[AI SDK provider contracts]
```

```mermaid
sequenceDiagram
  Telegram->>Worker: POST with webhook secret
  Worker->>Channels: validated sender and audience
  Channels-->>Worker: route or ignore
  Worker->>Assistant: original request for authorized route
  Assistant->>Gateway: Think turn with scoped tools
  Assistant-->>Telegram: reply
```

Preserve binding names, class migrations, main/self and workspace paths. Add tables
only. Before release replay old conversation and file fixtures across restart and
compare bytes. Block incompatible writes until recovery is tested. Roll back by
reverting the integrated change through reviewed main CI, retaining additive tables.
Verify the previous Worker can read the same fixtures and check delivery and logs.

Require format, lint, types, unit and Worker integration tests, build, package graph,
Terraform validation and independent review per PR. Merge once to main after full
stack replay. Match Actions SHA to deployment and smoke test health and unauthorized
requests without sending messages. Record evidence here before closing each row.

## Progress

Baseline passed 32 tests. The comparisons are in PRs #13 and #14.

### Package guide and verification

The Worker owns secrets, bindings, database access and external calls.
Use the exported package names from the app. `@h82/channels` maps a direct
owner message to a session and URL grants. `@h82/models` wraps an AI SDK
model and scopes fallback to compatible requests. `@h82/plans` accepts a
store and an executor so state transitions can run without Cloudflare.

From the repository root, run the following in Bash with the pinned mise tools.
The per-file process boundary avoids oversized Worker pool WebSocket frames.

```bash
set -e
pnpm install --frozen-lockfile
pnpm run check
(
  cd apps/agent
  for suite in test/*.test.ts; do pnpm test "$suite"; done
  pnpm build
)
terraform -chdir=infra/terraform fmt -check -recursive
terraform -chdir=infra/terraform init -backend=false -input=false -lockfile=readonly
terraform -chdir=infra/terraform validate
```

`check` verifies the workspace layout, builds the packages, runs their tests,
and checks format, lint and types for the apps, packages and scripts.
`check:packages` stops after the package tests. `pnpm check` in `apps/agent`
checks the app alone. The layout step rejects a package that breaks the
conventions below, a workspace that does not use the shared configs, relative
imports that leave their workspace, dependencies on apps, cycles and empty
discovery. Test doubles replace Telegram, model calls and Second Brain.
Run the Telegram suite for session and file continuity, prompt-refresh for
a pre-upgrade prompt, plans for alarm recovery and scoped-memory for lookup
isolation. These checks use disposable storage and never read production files.

#### Shared configs

`tsconfig.base.json` holds the compiler options for every workspace.
`packages/tsconfig.json` adds the library options on top of it.
`vite.config.ts` holds the format, lint and package build settings.
`apps/agent/vite.config.ts` adds the Cloudflare plugin to it. Lint override
globs resolve from the directory of the config that loads them, so write an
app's path both from the root and from the app.

#### Package builds

The app imports each package's built `dist/` output. The `dev`, `build`,
`check` and `test` scripts in `apps/agent` build its workspace dependencies
first. To pick up package edits while `pnpm dev` runs, start the package
watchers from the repository root in a second terminal:

```sh
pnpm --filter "./packages/*" --parallel run dev
```

`pnpm run build:packages` builds every package in dependency order. To build
one package and its dependencies, then test it:

```sh
pnpm --filter "@h82/models..." run build
pnpm --filter "@h82/models" run test
```

#### Add a package

Create `packages/<name>/` with these files. Copy `tsconfig.json`, which extends
`../tsconfig.json`, and `vite.config.ts`, which re-exports the root config,
from another package.

- `package.json` named `@h82/<name>`, with `"private": true`,
  `"type": "module"`, `"files": ["dist"]`,
  `"exports": { ".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" } }`
  and the scripts `"build": "vp pack"`, `"dev": "vp pack --watch --no-clean"` and
  `"test": "tsc -p . && node test/consumer.ts"`.
- `src/index.ts`, the only public entry point. Exports need explicit types
  because the build uses `isolatedDeclarations`.
- `test/consumer.ts`, which imports `@h82/<name>`, exercises each runtime
  export and throws on a mismatch. A `// @ts-expect-error` import of
  `@h82/<name>/src/index.ts` shows that internal files stay private.

Then run `pnpm install`. To use the package from the app, add
`"@h82/<name>": "workspace:*"` to its dependencies.

List a library the package imports under `dependencies`. List it under
`peerDependencies` when the consumer must supply the same instance, and repeat
it under `devDependencies` for the package's own build and test. Both stay
imports in `dist/`. The build fails when it would bundle a dependency, or when
the code imports a `node:` module.

Packages build with `vp pack`, which runs tsdown, using the `pack` settings in
the root `vite.config.ts`. Vite library mode was the alternative. On
`@h82/models`, `vp pack` took 0.17 s and emitted 3,142 bytes of JavaScript and
a declaration file. Vite library mode took 0.15 s, emitted 3,140 bytes and no
declarations.

### Background plans

Ask the Assistant to start a background plan with independent analysis or
drafting tasks. Save the returned plan ID to check its status and retrieve the
results, including after completion. Ask to pause, resume, cancel, or replace
unfinished tasks. Replacement keeps completed results and the original call
budget.

The Assistant runs one active or paused plan per Durable Object. A plan can
start with up to six tasks. The scheduler runs up to two tasks per 30-second
tick. Each task sees its prompt and the plan goal and uses the configured
Assistant model with a 1,000-output-token cap and a 20-second deadline. Workers
produce text without tools, workspace access, conversation history, or
automatic Telegram delivery. The configured model route can make one fallback
attempt per call. The plan reserves at most 12 calls across all revisions and
restarts.

Pause leaves in-flight calls eligible to save results. Cancellation and task
replacement discard late results for abandoned work. A restart retains
completed checkpoints and can retry interrupted tasks with a new reservation
from the same budget. Failed model calls appear in status. Ask to replace
unfinished work while the plan is active or paused, or start a new plan once
it reaches a terminal state.

## Deployment verification

The deploy job runs after CI and only on main. The build stores the Actions
commit in RELEASE_SHA. After Terraform applies, the job reads the sensitive
worker_origin output without printing the hostname. It retries two checks for
up to 90 seconds while the new release propagates.

1. GET /healthz must return only the expected release identifier. This route
   skips inference and storage and disables response caching.
2. POST /messengers/telegram/webhook without a secret must return 401 before
   reading a message. This check sends nothing to Telegram.

Run `infra/scripts/smoke.sh "$WORKER_ORIGIN" "$EXPECTED_SHA"` to repeat the
checks. The script requires Bash, curl and jq. A failed smoke step can mean
Terraform already changed production. Check the release ID before retrying.
If the new Worker is serving and failing, revert the release through a reviewed
PR and verify the resulting revert commit. Do not destroy Terraform resources,
replace the Assistant namespace or rotate bot credentials during rollback.
The smoke checks do not exercise live inference, memory or Telegram delivery.

## Stack 15 progress

- Merged to integration through #17. Channel routing, source comparisons,
  optional fallback, token ceilings and scheduled delivery passed review.
- #18 adds background execution. The last checkpoint now finalizes a plan.
- #19 adds capability-scoped actions and owner-managed procedures.
- #20 adds opt-in media. A failed forward consumes an attempt and permits retry.
- #21 adds post-apply verification. #22 adds scoped recall. Confirm the live SHA in the main deploy job before switching off any previous runner.

### Owner operations

Send `/status` in the bot’s private Telegram chat. The Worker verifies the
webhook secret and configured owner before returning the reply through Telegram.
The command bypasses model calls, tools, and conversation history.

The assistant keeps up to 100 recent audit events in its Durable Object.
Events contain a timestamp, a fixed event type, and either a webhook outcome
or numeric token totals where applicable. They exclude messages, command
arguments, URLs, identifiers, model names, credentials, and error details.
The public health endpoint continues to report the release only.

Status counts webhook dispatch failures and model completions within the retained
events. Token totals use provider-reported completion usage. Missing or invalid
counts contribute zero and each count is capped at one billion. Failed or
interrupted model calls without a completion are absent. Webhook outcomes count
dispatch attempts, including retries, and do not confirm Telegram delivery.
The audit has a count limit and no time-based expiration.

The synthetic evaluation fixtures in `apps/agent/test/operations.test.ts` cover
owner and non-owner requests, group requests, bad webhook secrets, command
bypass, content redaction, and eviction. Run them from `apps/agent` with
`pnpm test test/operations.test.ts`.

### Telegram lock recovery

If the Assistant restarts while Telegram is acknowledging a reply, the Chat
SDK can leave the next message queued behind an abandoned thread lock.
The pnpm patch for chat 4.49.0 checks the queue for up to 35 seconds and
uses the SDK lock acquisition path. A current holder keeps its lease. The
winner drains queued input without resending the earlier uncertain reply.
Recovery requires the waiting process to stay alive through expiry. A second
interruption can still delay processing until another message arrives.

Before updating chat, run the final Telegram regression without the patch.
Remove the patch only when the SDK drains the second message once after the
restart. The test holds the first acknowledgment and verifies both outgoing
message bodies independently. See [issue 24](https://github.com/hyperlapse122/think-agent/issues/24).
