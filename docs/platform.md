# Architecture and development

One Worker serves one owner. It checks the Telegram secret and the sender, answers the owner's commands itself, and passes other messages to one `Assistant` Durable Object named `main`. Think runs the conversation, and Second Brain is the only long-term memory.

A named conversation is a `Conversation` facet of `main`. It owns its messages. `Assistant` holds the first conversation and everything that all of them share: files, tools, budgets, approvals, schedules and deliveries.

```mermaid
graph TD
  Telegram --> Worker[apps/agent Worker]
  Worker --> Assistant[Assistant Durable Object]
  Assistant --> Think[Think: turns, actions, schedules, recovery]
  Assistant --> Conversation[Conversation: one facet for each named conversation]
  Assistant --> Delegate[Delegate: a research agent in the background]
  Assistant --> Models[packages/models: fallback and metering]
  Worker --> Channels[packages/channels: owner check]
  Assistant --> Brain[Second Brain service binding]
  Assistant --> MCP[MCP servers that the owner allowed]
  Models --> Gateway[AI Gateway]
```

| Concern | From the SDK | In `apps/agent/src` |
| --- | --- | --- |
| Conversation, order and recovery of messages | Think's turn queue, `messengerConcurrency = "concurrent"` | `/stop` and the other commands |
| Separate conversations | One facet for each, with `dynamicAgents` and `parentAgent()` | `conversations.ts`: names and which one is open. `chat.ts`: how a conversation runs a turn |
| Messages that answer nothing the owner sent | `Tasks` | `deliveries.ts`: one row for each message, with its result |
| Schedules | `schedule()` and `getScheduledTasks()` | `reminders.ts`, `monitors.ts` |
| Work in parallel | `runAgentTool()` with `detached` | `delegate.ts`: fixed tools, combined result |
| Browser | `Browser` and `browserTool` with Browser Run guardrails | `browser.ts`: one approved session with its domains and end |
| Second client | Think's chat protocol over a WebSocket | `client.ts`: the secret |
| Approval | `action()` with `kind: "durable-pause"` | `approvals.ts`: buttons, expiry, single use |
| MCP | `addMcpServer()` and OAuth | `mcp.ts`: permission for each tool |
| Usage and budgets | AI SDK usage | `runs.ts`: one row for each run |
| Checkpoints | Git in `@cloudflare/computer` | `checkpoints.ts` |
| Backup | Nothing | `backup.ts` |

Background messages are sent at least zero times and at most once. Telegram accepts no idempotency key, so a send that a restart interrupts becomes `uncertain`, and the owner decides whether to resend it.

## SDK first

Use the SDK's feature when it has one. Write code only for a gap that you can name, and remove that code when the SDK closes the gap. Keep these exceptions:

- `packages/models` decides when to fall back. Think's `fallback` option also falls back after a 400 or 401, so a wrong key would move the spending to the other model without a word.
- `skills.ts` holds the skills. A skill that the agent writes to an SDK source takes effect without review.
- Do not use `createExecuteTool` or `@cloudflare/codemode`. Think marks the execute tool as deprecated.

### Upgrade an SDK package

`agents`, `@cloudflare/think`, `@cloudflare/computer`, `ai`, `chat` adapters and the Cloudflare plugins have exact versions. Their storage formats have no way back, so a rollback needs a backup.

1. Export a backup and restore it into a recovery object, as [Operations](operations.md#back-up-and-restore) describes.
2. Change the version in `apps/agent/package.json` and `packages/*/package.json`, then run `pnpm install`.
3. Run `pnpm run check`, and in `apps/agent` run `pnpm test`.
4. Run these suites on their own. They cover what an upgrade breaks first: `pnpm test test/telegram-restarts.test.ts`, `pnpm test test/deliveries.test.ts`, `pnpm test test/delegate.test.ts` and `pnpm test test/backup.test.ts`.
5. Merge with staging on. Production gets the commit only after the live check passes.

A backup from the old release can fail to load into the new one with `This release stores … in another form`. Then restore it with the old release.

## Packages

`packages/channels` checks a direct owner message and collects its links. `packages/models` wraps an AI SDK model with fallback and metering. The app imports both by name.

Run everything that CI runs from the repository root:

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

One process for each suite avoids WebSocket messages that are too large for the Worker pool. The suites use fakes for Telegram, the model, the web and Second Brain. `scripts/check-workspaces.mjs` enforces the package layout.

### Shared configs

`tsconfig.base.json` holds the compiler options for every workspace.
`packages/tsconfig.json` adds the library options on top of it.
`vite.config.ts` holds the format, lint and package build settings.
`apps/agent/vite.config.ts` adds the Cloudflare plugin to it. Lint override
globs resolve from the directory of the config that loads them, so write an
app's path both from the root and from the app.

### Package builds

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

### Add a package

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

### Staging

Staging is a second Worker with its own Durable Objects, AI Gateway, Terraform state and Telegram bot. It is off until you turn it on:

1. In the `staging` GitHub environment, set the secrets `TELEGRAM_BOT_TOKEN`, `TELEGRAM_OWNER_ID`, `OWNER_BACKUP_SECRET`, `ANTHROPIC_API_KEY`, `EXA_API_KEY`, `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`. A missing one falls back to the repository secret of the same name, which production uses. The deployment stops if the bot already has a webhook on another Worker.
2. Send `/start` to the staging bot from the owner's account. A bot can't write first.
3. For memory, deploy a second Second Brain and set the repository variable `STAGING_SECOND_BRAIN_WORKER` to its name. Set `STAGING_SECOND_BRAIN_CONTEXT_WORKSPACE` too if its workspace has another name. Without the Worker, staging runs with memory off.
4. Set the repository variable `STAGING_ENABLED` to `true`.

From then on, `deploy.yml` deploys each commit to staging first and runs `apps/agent/scripts/staging-check.mjs`: an answer that used a tool, a reminder, and a note saved and recalled. Production waits for it. The check spends model tokens, and its answers arrive in the staging bot's chat.

### Releases

After production deploys, `deploy.yml` creates a tag and a release whose notes list the merged pull requests. The tag points to the commit that `/status` and `/healthz` report.
