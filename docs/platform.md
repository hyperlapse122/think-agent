# Architecture and development

One Worker serves one owner. It checks the Telegram secret and the sender, answers the owner's commands itself, and passes other messages to one `Assistant` Durable Object named `main`. Think runs the conversation, and Second Brain is the only long-term memory. `SOUL.md` in R2 holds the character. To add a command, put it in `apps/agent/src/commands.json` and handle it in `Assistant.ownerCommand()`.

A named conversation is a `Conversation` facet of `main`. It owns its messages. `Assistant` holds the first conversation and everything that all of them share: files, tools, budgets, approvals, schedules and deliveries.

See the [Telegram dependency inventory](messenger-contract.md) for the Think messenger contract and the paths that bypass it.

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
  Assistant --> Soul[SOUL.md in R2]
  Assistant --> MCP[MCP servers that the owner allowed]
  Models --> Gateway[AI Gateway]
```

| Concern | From the SDK | In `apps/agent/src` |
| --- | --- | --- |
| Conversation, order and recovery of messages | Think's turn queue, `messengerConcurrency = "concurrent"` | `/stop` and the other commands |
| Separate conversations | One facet for each, with `dynamicAgents` and `parentAgent()` | `conversations.ts`: names and which one is open. `chat.ts`: how a conversation runs a turn |
| Messages that answer nothing the owner sent | `Tasks` | `deliveries.ts`: one row for each message, with its result |
| Character | Context block `soul` with `set_context` | `soul.ts`: the R2 file, conflicts, undo |
| Memory | Context blocks `memory` and `recalled` with `search_context` | `second-brain.ts`: `Memory`, which asks Second Brain once for each message. [ADR 3](adr/0003-soul-and-memory.md) |
| Schedules | `schedule()` and `getScheduledTasks()` | `reminders.ts`, `monitors.ts` |
| Work in parallel | `runAgentTool()` with `detached` | `delegate.ts`: fixed tools, combined result |
| Browser | `Browser` and `browserTool` with Browser Run guardrails | `browser.ts`: one approved session with its domains and end |
| Second client | Think's chat protocol over a WebSocket | `client.ts`: the secret |
| Approval | `action()` with `kind: "durable-pause"` | `approvals.ts`: buttons, expiry, single use |
| MCP | `addMcpServer()`, OAuth and `SkillsClient` | `mcp.ts`: permission for each tool. `mcp-skills.ts`: approval of each skill. `mcp-oauth.ts`: the client's metadata and clients registered by hand |
| Usage and budgets | AI SDK usage | `runs.ts`: one row for each run |
| Checkpoints | Git in `@cloudflare/computer` | `checkpoints.ts` |

Background messages are sent at least zero times and at most once. Telegram accepts no idempotency key, so a send that a restart interrupts becomes `uncertain`, and the owner decides whether to resend it.

### Queued delivery rollout and recovery

Each new delivery stores its provider and a keyed fingerprint of the original owner destination. The fingerprint uses a key kept in the Durable Object's private storage. Bot token rotation leaves the fingerprint valid for the same Telegram owner. The queue checks the destination before sending each part and before accepting a manual resend. Replaying an existing delivery key preserves its original destination and content.

Before rollout, let wanted deliveries reach their original owner where possible. On startup, the Worker adds nullable binding columns to the existing queue. Unbound pending rows become `failed`, and unbound sends in progress become `uncertain`. The migration keeps their payload, progress, and deduplication keys. Current owner settings cannot establish the destination of a legacy row.

`/deliveries` hides message previews when the destination cannot be verified. If an owner setting changed by mistake, restore the original setting and use `/deliveries resend ID`. Check Telegram first when the delivery was uncertain. For a legacy row, use `/deliveries dismiss ID` and request a fresh result if you still need it. A fresh result is a new delivery and uses the current owner settings. Keep the binding checks in any recovery release because older code sends queued content using only the current owner settings.

## SDK first

Use the SDK's feature when it has one. Write code only for a gap that you can name, and remove that code when the SDK closes the gap. Keep these exceptions:

- `packages/models` decides when to fall back. Think's `fallback` option also falls back after a 400 or 401, so a wrong key would move the spending to the other model without a word.
- `skills.ts` holds the skills. A skill that the agent writes to an SDK source takes effect without review.
- Do not use `createExecuteTool` or `@cloudflare/codemode`. Think marks the execute tool as deprecated.

### Model fallback policy

`routeModel` tries the primary first, then the optional `fallback`, then the entries in `fallbacks` in order. It skips routes that lack support for tools or files present in the request. A provider and model ID pair is tried at most once per call.

A retryable provider error can advance the chain before the stream emits output. The router buffers up to 32 preamble parts while another route is available. Once it forwards the buffer or receives content, tool activity, or any other part outside the preamble, it keeps that stream. Calls with provider tools stay on the primary because the provider can execute a tool before it emits output. SDK callers using a fallback chain should set `maxRetries: 0` and leave `streamRetries` unset so the SDK does not start a second chain.

Every attempt uses the same output cap. The meter must admit each attempt and settle it against the model that ran before routing can continue. Abort, admission refusal, settlement failure, and permanent provider errors stop the chain. When the last route fails, its error reaches the caller through the original generation or stream interface.

[ADR 5](adr/0005-watchdog.md) proposes a model-free file watchdog and describes how it would use scheduled tasks and the delivery queue.

### Telegram delivery across restarts

The Agents 0.37.1 channel sink clears its posting checkpoint before the task settles. If the Worker restarts in that gap, recovery can post the same reply again. The local patch keeps the checkpoint until settlement unless the channel confirms a retryable failure. A new send also clears the previous attempt’s failure flag so recovery cannot tell the owner a successful reply failed.

Remove this hunk from `patches/agents@0.37.1.patch` once the upstream sink preserves both guarantees. Run `test/telegram-restarts.test.ts` without the hunk and check that a rate-limited send retries, a restart after the accepted post produces no second message, and the next turn can still send the same text.

### Upgrade an SDK package

`agents`, `@cloudflare/think`, `@cloudflare/computer`, `ai`, `chat` adapters and the Cloudflare plugins have exact versions. Their storage formats have no way back, and there is no backup. Once the new version has written its format, a revert can't roll the upgrade back.

1. Change the version in `apps/agent/package.json` and `packages/*/package.json`, then run `pnpm install`.
2. Run `pnpm run check`, and in `apps/agent` run `pnpm test`.
3. Run these suites on their own. They cover what an upgrade breaks first: `pnpm test test/telegram-restarts.test.ts`, `pnpm test test/deliveries.test.ts` and `pnpm test test/delegate.test.ts`.
4. Merge. Production gets the commit after CI passes. Then send the agent a message that needs a tool.

## Packages

`packages/channels` checks the provider and sender of private owner messages and button presses and collects links from authorized messages. `packages/models` wraps an AI SDK model with fallback and metering. The app imports both by name.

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

The job then checks the registered webhook URL with Telegram. It fails if
updates are pending and Telegram reported a delivery error in the last five
minutes.

Before any dependency or fixture probe, Deploy sends an authenticated
`GET /owner/smoke` with the same bearer token and quoted `If-Match` SHA as
the POST requests. The Worker checks its own release first. It then reads
the release from the named checkpoint, transcript, conversation, approval,
MCP grant, event, skill, and model settings objects without running their fixtures. The two
approval and grant objects share a class but have separate names.

HTTP 200 returns only `{"release":"<expected-sha>","readiness":"ready"}`
when all eight match. Deploy waits two seconds between reads only for an
empty HTTP 412 from a stale Worker or an exact HTTP 200 response with the
expected Worker SHA and `"readiness":"skew"` from valid, differing object
SHAs. Each read gets the time left in a 35-second window. Deploy stops
when another two-second wait would leave no time for a read. At most
18 reads fit, including the first one. A Worker without GET
support, an object without the release RPC, malformed evidence, authentication
failure, HTTP 503 or a timeout fails the check immediately. The response
omits object identifiers, individual releases and RPC errors.

On success and failure, Deploy logs elapsed seconds, GET attempts,
`worker_skew` (empty HTTP 412 responses) and `object_skew` (validated HTTP 200
responses reporting skew). Failures also include a fixed reason.
`skew_deadline` means the last confirmed skew left no time for
another poll. `deadline` means a response arrived or finished validation
too late. Other reasons are `auth` (401 or 403), `unavailable` (503),
`malformed` (invalid 200 or nonempty 412), `http` (other statuses) and
`transport` (request failure, including a curl timeout).

An authenticated POST to `/owner/smoke` checks the expected release,
reads Second Brain when enabled, generates a short response through AI Gateway
and runs a search. These checks send no Telegram message and do not verify
end-to-end chat delivery.

Set `OWNER_CLIENT_SECRET` and `TELEGRAM_BOT_TOKEN` in the environment. Set
`MEMORY_ENABLED=false` for a release with memory disabled. Set
`ASSISTANT_FALLBACK_MODEL` if the deployment configures a Workers AI fallback.
Run `infra/scripts/smoke.sh "$WORKER_ORIGIN" "$EXPECTED_SHA"` to repeat the
checks. The script requires Bash, curl and jq. A failed smoke step can mean
Terraform already changed production. Check the release ID before retrying.
If the new Worker is serving and failing, revert the release through a reviewed
PR and verify the resulting revert commit. Do not destroy Terraform resources,
replace the Assistant namespace or rotate bot credentials during rollback.

### Checkpoint smoke check

Deploy runs the checkpoint probe after the dependency smoke check. The probe sends one request with the checkpoint media type and the same release and credential. It records the verified release and checkpoint status in the log and step summary. A failed, mismatched, or invalid response fails the Deploy step.

To repeat just the checkpoint probe, set `WORKER_ORIGIN` to the deployed HTTPS origin and `EXPECTED_SHA` to the release commit. Use the deployed `OWNER_CLIENT_SECRET` in the environment.

```sh
printf 'Authorization: Bearer %s\n' "$OWNER_CLIENT_SECRET" |
	curl -qSs --fail-with-body --proto '=https' --max-time 35 --header @- \
		--header "If-Match: \"$EXPECTED_SHA\"" \
		--header 'Accept: application/vnd.think-agent.checkpoints-smoke+json' \
		-X POST "${WORKER_ORIGIN%/}/owner/smoke"
```

Success returns HTTP 200 and `{"release":"<release-sha>","checks":{"checkpoints":"ok"}}`. Record the returned release and checkpoint status as evidence. HTTP 401 indicates invalid credentials. HTTP 412 means the Worker release differs from the requested release.

HTTP 503 returns `{"release":"<release-sha>","checks":{"checkpoints":"failed"},"stage":"diff"}` when the diff throws or lacks a required marker. Deploy records only the verified release, verdict and allowed stage. It stops on HTTP 503 without retrying.

- `release` means the Durable Object rejected the Worker release before touching storage. `rpc` means the call failed or returned no recognized result.
- `reset`, `alarm` and `setup` cover clearing old state, scheduling recovery and preparing the workspace.
- `create`, `edit` and `diff` cover the original checkpoint, changes to the files and the comparison.
- `undo` and `inverse` include verifying the restored files and branch in each direction.
- `cleanup` means the final storage reset failed. It takes precedence over any earlier failure.

The check runs `Checkpoints` in the SQLite workspace of a dedicated Durable Object. It compares synthetic changes, restores original text and binary bytes, and uses the inverse checkpoint to recover the edits. The same check verifies added and deleted files in both directions. All requests use one fixed workspace. Query parameters and request bodies play no part in the check. The object clears the workspace after each run and schedules cleanup before writing files so an interrupted run can be removed. The probe uses local Git and SQLite only.

### Transcript search and usage smoke check

Deploy runs the transcript probe after the checkpoint probe. The probe writes two synthetic turns through the Cloudflare Sessions capability that Think uses for storage. It calls `Transcript.search` for a case-insensitive marker, a Korean marker followed by a particle, and an absent marker. Both positive searches must return exactly the expected role, turn text, and adjacent turn. The absent search must return zero matches.

The probe uses one fixed `TranscriptSmoke` Durable Object in its own SQLite namespace. It takes no fixture input from requests and uses no owner conversations or external services. The object serializes runs and clears storage after each one. It arms a 60-second cleanup alarm before writing so interrupted runs can be cleared.

After the searches pass, the probe meters synthetic usage through `Runs` in the same scratch SQLite database. It compares the daily totals and model breakdown from the formatter used by `/status` to expected lines. The fixture mixes two priced models in one chat run, uses one model for compaction with zero input, and records an unpriced model in a second run. It checks token-weighted cache hits, separate model and purpose rows, and costs calculated from fixture prices. Provider routing, the live fallback canary, and Telegram delivery require separate acceptance.

The delegated budget fixture uses a 500-token parent limit and a 1,000-token daily limit. Sibling reservations fill the parent limit together. An independent run can spend the remaining daily allowance. At each limit, the shipped model wrapper must reject one more token before invoking its synthetic generation callback. After aborting one child and settling the other, a replacement fits both limits exactly. The probe flushes SQLite writes and opens a fresh `Runs` ledger on the same storage to check the parent's remaining allowance and count each child's cache-adjusted usage and cost once.

Budget failures report one of four stages. `parent-budget` covers sibling reservations and parent denial. `daily-budget` covers the independent reservation and daily denial. `budget-recovery` covers the aborted hold and replacement admission. `delegated-usage` covers the reopened ledger, including its totals and model breakdown. The probe uses synthetic reservations, usage and prices. Offline Worker tests separately exercise daily denial and recovery through the Delegate-to-Assistant RPC with a fake model. These checks use no deployed budget settings or live model calls.

To rerun this probe alone, use the checkpoint command above with `Accept: application/vnd.think-agent.transcript-smoke+json`. A pass returns HTTP 200 and `{"release":"<release-sha>","checks":{"transcript":"ok"}}`. HTTP 503 reports `{"release":"<release-sha>","checks":{"transcript":"failed"},"stage":"korean"}` when the Korean search throws or its result fails validation.

Deploy records the verified release, verdict and failure stage in the job log and step summary. The stage identifies the operation that failed. It excludes message text, search terms and exception details.

- `release` means the fixture rejected the Worker release. `rpc` means the Worker received no recognized fixture result.
- `reset` and `alarm` cover clearing previous storage and scheduling cleanup.
- `sessions` covers SDK startup. `append` covers writing both turns.
- `english`, `korean` and `absent` identify the search and its assertions.
- `usage` covers recording mixed model usage and checking the formatted report.
- `cleanup` means the final storage reset failed. It takes precedence over any earlier failure.

A failed probe or invalid response stops Deploy without a retry. Older failures without a stage cannot identify the failed operation.

### Diagnostics smoke check

Deploy runs the diagnostics probe after the transcript probe. It shares the binding, secret, and metadata checks used by `/doctor`. It checks the deployment primary and every effective route in `ASSISTANT_FALLBACK_ROUTES` through the route's provider. A route that matches the primary is skipped. An explicit empty array disables fallback checks. When the ordered setting is unset, the probe checks the legacy Workers AI fallback if configured.

Use `/doctor` to check the owner's selected fallback routes. The deployment probe checks Second Brain through its tool catalog. It reads no notes, owner settings, chats, or MCP state and makes no model generations.

The authenticated request uses the diagnostics media type and requires the full release SHA in `If-Match`. Deploy checks the response against the SHA already confirmed by health, the release line format used by `/status`, and the expected memory and fallback settings. Invalid fallback configuration, unavailable metadata for any effective route, or an invalid response fails the Deploy step. The job log and step summary record the full release SHA and a single diagnostics verdict.

To rerun the request alone, use the checkpoint command above with `Accept: application/vnd.think-agent.diagnostics-smoke+json`. HTTP 200 reports a pass on the Worker's configuration. HTTP 503 reports a failed check. The response contains `release`, `statusRelease`, and `checks` with `diagnostics`, `memory`, and `fallback` verdicts. The full deploy script also compares the response with deployment expectations.

### Named-conversation smoke check

Deploy runs the conversations probe after diagnostics. It uses the production `/new` and `/resume` selection logic and the reply target resolver used by the Telegram messenger. In a dedicated `ConversationSmoke` Durable Object, the probe opens two named SDK facets with independent SQLite session stores. It appends synthetic prompts and delayed replies, resolving each reply by its original message ID while the other conversation is open. After switching, it checks the exact message history and requires searches to find local markers and exclude markers from the other conversation.

The probe uses `OwnerSearch` and `Transcript` to find the same Korean word with a particle in both named conversations. A scoped search must return just the requested conversation. The probe opens the match and follows the newer-page command. A synthetic message containing a credential must be absent from the hits and appear as a redaction in context. The active selection must stay unchanged. After resetting the inactive conversation, the probe reuses the match's message ID and position and requires the original reference to be rejected.

The active reset check starts a completed turn, seeds an unrelated running ledger row, and holds a turn in a local model stream. It resets the inactive conversation through `/reset NAME confirm` and the shipped `Chat.clearMessages()`. The selected run must end as aborted with an end time. The unrelated row must remain running and the completed row must keep its end time. The probe restarts and resumes the reset facet and checks for empty history and no pending work.

With the reopened SQLite ledger, the probe injects completed, empty and error responses for the cleared run into the same response decision that `Assistant.endTurn` calls. All three must leave the aborted status and end time intact and make zero calls to the local approval, skill review and delivery callbacks. A sibling response must reach all three callbacks for the sibling conversation. The probe also interrupts a background response's first local delivery after the run settles and verifies that retrying with a reopened ledger reaches delivery with the same key and preserves the end time.

The fixture runs one probe at a time. It takes no input from the request body or query string. It arms a 60-second cleanup alarm before writing and deletes the two facets, selection records, search references, reset state and run ledger after each run. Offline faults verify failure, cleanup, and successful reruns when settlement is missing, touches the unrelated row, allows a late overwrite, overlooks the aborted status, or suppresses a sibling response or a completed retry.

The probe uses synthetic named conversations with bindings withheld from their turn hosts. Think discards the response hook on reset, so the probe supplies synthetic hook inputs directly to the shared decision. The local callbacks verify the decision to initiate review, approval and delivery. Production `Assistant` wiring, real review and approval processing, delivery persistence and deduplication, main-conversation search, search expiry, navigation to older pages, filtering against configured secrets, provider calls, and Telegram authorization, formatting and delivery require separate evidence.

To rerun this probe alone, use the checkpoint command above with `Accept: application/vnd.think-agent.conversations-smoke+json`. A pass returns HTTP 200 and `{"release":"<release-sha>","checks":{"conversations":"ok"}}`. HTTP 503 returns `conversations: "failed"`. Deploy fails if the check fails or the response does not match the expected release and format. The Deploy log and step summary record only the release and verdict.

### Action approval smoke check

Deploy runs the approval probe after the named-conversation probe. The probe parks a Think `action()` in a dedicated SQLite Durable Object facet. A local model adapter supplies the same synthetic tool call on each turn. The action increments a counter in the facet. The probe runs the same callback identity check, approval queue, and decision dispatch as the Telegram flow.

The probe requires rejection and expiry to leave the counter at zero. Approval must increment it once. Callbacks from a different sender or a group chat, duplicate callbacks, and decision retries must leave the effect count unchanged. Concurrent requests share a run. The probe deletes the facet and its approval records after each run. A scheduled cleanup clears interrupted runs.

The probe then opens a separate SQLite facet with its own Workspace. It presents synthetic drafts through the delegated edit action and checks that each review shows the exact source and replacement. Rejection, changed draft text, revoked file access, and a second approval for the original revision must leave the file untouched. The first of two competing approvals to apply must write the exact replacement, preserve file permissions, and record the changed file in a receipt. Replaying that approval must preserve later changes and reuse the receipt.

The winning draft uses a schema-validated synthetic research result from the delegation store. After commit, two owner-selected checks run against copies of the exact committed revision. The SDK's Codemode backend executes the fixed final-newline and JSON checks in a child facet. The final-newline check passes and the JSON check fails. The probe verifies the research result in the parent summary, the edit receipt, and the reported check outcomes and tool evidence. It also requires refusal of stale selections, check replay, and revoked access. All facets share the approval probe's deadline and cleanup alarm.

To rerun the probe alone, use the checkpoint command above with `Accept: application/vnd.think-agent.approvals-smoke+json`. HTTP 200 returns `{"release":"<release-sha>","checks":{"approvals":"ok"}}`. HTTP 503 reports `approvals: "failed"`. Deploy requires the expected release and response format. The log and step summary record only the release and verdict.

The probe supplies synthetic research and draft replies, owner callback events, and a local preview delivery record. It captures the parent summary input and reads the owner status report locally. The fixture calls the shared delegated check tool directly with synthetic files. The SDK runs fixed code with outbound access disabled. The probe makes no model, Telegram, or research provider calls. Use the live acceptance procedure to verify owner Telegram delivery and interaction. [Live acceptance procedure](parity-acceptance.md)

### Saved MCP grant smoke check

Deploy runs the MCP grant probe after the action approval probe. A separate named SQLite instance exercises the same grant store, `/approvals` commands, and dispatch authorization that serve owner turns. The probe creates its own synthetic approval requests and substitutes a local counter for the remote MCP transport. The production transport guard still runs before the counter changes.

The probe checks one-time approval, exact-call reuse in one conversation or across conversations, and owner-only listing and revocation. It tests reset, changed arguments, and attempts to use a saved grant from an unattended or delegated turn. It revokes grants while the connection resolves and again just before the local transport would run. Both cases must leave the effect count unchanged. Concurrent requests share one run. The probe clears its grant tables and MCP keys after each run. An alarm cleans up interrupted runs.

The same probe runs `mcp` discovery against a synthetic catalog in the isolated instance. It checks compact English and Korean search, server filtering, paging without schemas, and exact schema lookup. Unapproved tools, changed definitions awaiting renewed permission, revoked tools, and disabled servers must stay out of discovery. Both `list` and `describe` must leave the tool dispatch and transport effect counts unchanged.

To rerun the probe alone, use the checkpoint command above with `Accept: application/vnd.think-agent.mcp-grants-smoke+json`. HTTP 200 returns `{"release":"<release-sha>","checks":{"mcp-grants":"ok"}}`. HTTP 503 reports `mcp-grants: "failed"`. Deploy requires the expected release and exact response format. The log and step summary record only the release and verdict.

The probe verifies internal policy on the deployed Worker with synthetic inputs. The live acceptance procedure still requires interactive owner approval in Telegram and a call to an external MCP server. [Live acceptance procedure](parity-acceptance.md)

### Event admission smoke check

Deploy runs the event probe after the saved MCP grant probe. It submits synthetic requests through the production event webhook handler. The probe requires an invalid credential to leave the queue empty. It then checks that concurrent notification and task submissions with the same ID produce one pending notification with the original text. It simulates a launcher rejection and a lost acknowledgement after a successful launch request. In each case, a retry must request one more launch with the original delivery ID, run number, and queued text. The probe fills the admission window and verifies 50 distinct deliveries. At capacity, the probe requires a new ID to return HTTP 429 and an accepted ID to return HTTP 200.

The probe uses one fixed `EventSmoke` Durable Object with its own SQLite storage and a local delivery launcher. It uses synthetic event credentials and makes no model or Telegram calls. The object serializes runs, clears storage after each run, and arms a 60-second cleanup alarm before writing.

Before admitting events, the probe advances a synthetic job cursor and inserts a delivery using the shipped queue in one SQLite transaction. It throws after observing both writes and checks that the cursor and row roll back together. On commit, a rejected launch leaves the original row pending. A replay with replacement text must preserve the original row. A fresh queue over the same storage resumes that row and enters its task body with the original ID, run, and text.

The local send callback interrupts that task after it records `sending`. A second queue instance must mark the row `uncertain`, keep its text, and make no further send attempt during replay or recovery. Failures report `delivery-rollback`, `delivery-replay`, `delivery-recovery`, or `delivery-uncertain`. The probe uses scratch storage and local callbacks only. It simulates interruption by reopening the queue and does not verify Durable Object eviction, Agents task journaling, a real job cursor, or Telegram delivery.

To rerun the probe alone, use the checkpoint command above with `Accept: application/vnd.think-agent.events-smoke+json`. HTTP 200 returns `{"release":"<release-sha>","checks":{"events":"ok"}}`. HTTP 503 returns `events: "failed"`. Deploy requires the expected release and exact response format. On failure, the log and step summary also include a fixed stage name when available. The Worker calls the event fixture once. Release skew after readiness fails the probe immediately. Older objects return only a boolean, so their failures have no stage and fail immediately. Use the live procedure to verify Telegram delivery, calendars, and monitors. [Live acceptance procedure](parity-acceptance.md)

### Approved skills smoke check

Deploy runs the skills probe after the event probe. The probe uses the shipped Skills tool and owner commands on a synthetic package in a dedicated SQLite Durable Object. It checks that pending skills cannot be read and that reference reads require a valid path and the active revision.

The probe proposes a partial edit against the active revision and verifies that the owner review names the exact reference and shows the complete resulting package. Reads continue to return the original package until approval. After approval, the target contains the exact replacement and the procedure and other reference retain their original content. The probe checks that ambiguous matches, patch requests against an old revision, and approvals of superseded proposals are refused. It also checks full replacement and stale reads and approvals after replacement. Undo must issue a fresh revision ID and restore the original package after either kind of edit.

The probe archives the package and checks that it appears only in the owner's archived list. Reads, replacement proposals, and undo must fail while it is archived. Restore must issue a fresh revision, retain both references, and reject reads and edits pinned to the previous revision.

The probe also checks that procedure reads increment usage, reference and rejected reads leave the count alone, and pins and counts survive edits, undo, and restore. It tests pin and unpin against the active revision and rejects obsolete or archived revision IDs. All usage data belongs to the scratch object and is cleared with the fixture.

The probe runs the shipped `/learn` source readers with a synthetic HTTPS response, a scratch workspace, and two stored transcript sessions. It checks that redirects, oversized files and responses, malformed skill files, and unsafe content create no proposal. Only eligible user text in the selected transcript reaches the drafting callback. Switching conversations during drafting discards the result, even after reopening the original conversation. The probe reads back all three pending proposals, verifies they are hidden from the runtime, and exercises explicit approval, rejection, and refusal of stale approval.

The repository refresh fixture supplies synthetic bytes for a raw GitHub `SKILL.md` URL. It verifies the source URL and SHA-256 fingerprint in review and confirms that identical bytes create no proposal. A changed file enters review while the runtime continues to read the approved revision. After approval, a competing pending update cannot activate. Undo issues a fresh revision and restores the original procedure, source URL, and fingerprint when the fixture reopens the Skills store. Redirects, instruction overrides, and synthetic credentials create no proposal. Offline fault tests require the fixed HTTP 503 verdict, scratch storage and alarm cleanup, and a successful rerun. This covers the learning reader and Skills state in scratch storage with injected responses. Real GitHub downloads, Telegram delivery, model calls, and owner storage require separate evidence.

The probe finds the two active skills through `/skills overlaps` and checks that consolidation review includes both source revisions and the complete reference contents. A pinned source blocks approval. Successful approval archives both originals and activates the combined skill. Undo deactivates the combined skill, restores both original procedures and their references under fresh revision IDs, and rejects reads against the old revisions.

The probe also schedules a synthetic recurring report and dispatches a synthetic delegated task with an approved revision. It checks that both get the procedure and reference paths, with reference contents available only after an explicit read. The report cannot cancel a reminder, a background turn cannot attach a skill to a delegation, and the attachment grants no URL access. An approved edit or archive invalidates the old revision before the report can use it or the delegation can launch.

The saved report fixture edits and reschedules a synthetic recurring job in scratch storage. It verifies that the old schedule and a callback while paused produce no submission or job history. An explicit manual run uses the edited text, the saved conversation, and the pinned skill under the schedule origin. Replaying the saved request produces one submission and one manual history row. The run leaves the paused state and replacement schedule in place. After resume, the replacement callback delivers the edited text with a separate occurrence and history row, even when both use the same synthetic due time.

The fixture reopens the reminder and history stores over the same SQLite database. It invokes the saved scheduler callback directly and stores synthetic report submissions locally. Offline fault tests check for HTTP 503, removal of the scratch database and its cleanup alarm, and a successful rerun after the fault is removed. The fixture covers job state, dispatch, and report skill binding. Actual scheduler wake-up, Telegram delivery, and provider execution require separate live acceptance.

The same fixture checks report token caps using the production dispatch and metering code. A manual request keeps the cap saved when it was queued. A scheduled callback snapshots the cap on its first dispatch attempt and keeps it when retried after reopening the scratch stores and clearing the saved cap. Synthetic model attempts verify the cache discount, retained estimates for missing or partial usage and interrupted calls, and denial of further calls after reported usage exceeds the cap. A new uncapped run still hits the fixture's per-run and daily limits, and a literal reminder follows the text delivery path without a budget snapshot.

The probe uses fixed synthetic limits and never reads the owner's cap settings or production usage. It checks SQLite persistence by reopening the stores over the same scratch database. It exercises a dispatch retry directly. Scheduler wake-up, live approval continuation, provider accounting and Telegram delivery are outside this probe.

The saved report fixture also verifies per-report tool restrictions. A manual request snapshots its list at queue time, and a scheduled occurrence snapshots its list on the first dispatch attempt. Tightening removes permissions from both snapshots. After clearing the setting and reopening the SQLite stores, the queued manual request and retried scheduled occurrence stay restricted, new manual and scheduled runs use default tools, and an independently restricted sibling keeps its own list. A web search bound before tightening is denied before reaching the synthetic search provider. A synthetic delegated follow-up and its browser approval continuation resolve to the original report's narrowed scope.

This check invokes job dispatch directly and records the approval in scratch storage. It covers saved scopes, continuation ancestry and the web-tool dispatch guard. Model tool selection, actual child launches, browser execution, and the Telegram command and approval flows require separate evidence. The authenticated Skills probe returns only the release and its aggregate verdict. Offline fault tests check that failures return HTTP 503, leave the scratch storage and alarm empty, and allow a successful rerun.

The probe exercises the deployed delegation and continuation logic against scratch SQLite. It verifies that an explicit model and effort survive a follow-up after the default changes, and that duplicate delivery of the same request launches one child. The follow-up has its own work ID, result and tool evidence. It carries the original task and result, approved skill revision, structured result contract and tool allowlist. A revoked URL and a URL named only in the follow-up stay out of the child’s grants. The probe checks contract rejection, cross-conversation rejection and refusal when the conversation’s permission snapshot has expired. Rejected requests must launch no child.

The probe serializes runs, clears its storage before returning, and uses a 60-second alarm to clean up an interrupted run. It invokes the production scheduling and attachment logic with local callbacks for report submission and delegated child launch. The probe makes no external calls. It uses local callbacks for HTTPS responses and skill drafting. Real HTTPS downloads, model drafting, and owner commands through Telegram require separate live acceptance, as do live scheduling and delegated model execution.

The continuation fixture calls the same delegation method as `/continue` with synthetic message IDs, model catalog and defaults, tool availability, child results and evidence, and in-memory completion delivery. It makes no Telegram, provider or tool requests and consumes no additional release model budget.

The workspace delegation fixture writes synthetic files to the Think Workspace in the scratch object and runs the shipped `/delegate_files` submission, file reads, revocation, and continuation logic against its SQLite storage. Each sibling can read only its own selected file. Replaying a submission with different paths keeps the original selection, and naming more files in a follow-up grants no access to them. Editing a selected file blocks a new continuation. Revoking a grant blocks reads and result acceptance in a running continuation, even after replay. Child launches, tool calls at the parent read boundary, and result delivery are simulated locally. The fixture uses no owner files, model, Telegram, or network calls and adds no release model spend. Offline fault tests require a failed verdict and cleared scratch storage after a permission regression.

The individual cancellation fixture uses the shipped delegation logic and SQLite storage in the Skills scratch object. It denies a stop from another conversation, interrupts the selected child’s stop, and reopens the parent over the same database to retry it. The owner report retains the original task positions and records the synthetic tool history for the stopped task. Late results and repeated completion callbacks leave one combined delivery containing the successful and failed siblings. Child launch, stop, tool evidence, and delivery are synthetic. The local delivery callback deduplicates by work ID to model the combining turn’s delivery contract. The fixture uses no owner data, provider generation, or network calls. Offline fault tests verify a failed verdict, removal of scratch storage and its alarm, and a successful rerun.

The background review fixture runs repeated multi-step tasks through the AI SDK with a synthetic model. It stores the completed turns in scratch SQLite and calls the same review code as the assistant. A low review allowance blocks drafting while the foreground task still completes. Replay of a completed turn makes no second model call, and repeated work produces at most one proposal for a procedure.

The fixture checks that pending and rejected skills stay out of the runtime catalog and cannot be read. After explicit approval, a later AI SDK turn reads the exact revision and procedure through the shipped `skills` tool. Archiving removes that access. Resetting the source during generation discards the in-flight draft. Offline fault tests require HTTP 503, scratch storage and alarm cleanup, and a successful rerun after each fault is removed.

The fixture supplies synthetic chat messages, model selection, usage, and owner commands. It exercises transcript lookup, review admission and accounting, and skill approval and retrieval. Live provider routing, model judgment, and Telegram delivery are outside this probe. It uses no owner data, network calls, or release model budget.

To rerun the probe alone, use the checkpoint command above with the header `Accept: application/vnd.think-agent.skills-smoke+json`. HTTP 200 returns `{"release":"<release-sha>","checks":{"skills":"ok"}}`. HTTP 503 returns the same fields with `"skills":"failed"`. Deploy validates the expected release and the exact response shape before it records the release and verdict in the log and step summary.

### Model settings smoke

After the skills check, the deployment smoke opens the shipped `/model` menu in its own SQLite Durable Object. It reads both catalogs through the existing AI binding, chooses a different Anthropic model and supported effort, and selects a Workers AI fallback whose metadata advertises tool calling. It checks the effort buttons against the selected model's capabilities, reopens settings, verifies next-turn resolution, rejects an older reset button, and restores the deployment defaults.

The catalog reads share an eight-second deadline and retain the existing page limits. The fixture deletes its menu and settings records after the run and arms a 60-second cleanup alarm for interruptions. It uses no owner storage and makes no generation or Telegram calls. Missing metadata or a lack of compatible selections fails the release check.

The same probe reuses the loaded catalogs to verify per-report routing. In scratch storage it sets a scheduled-report default and a different model for one synthetic report. The production selector and manual queue store the chosen route for that report and the default for its sibling. After clearing the override and reopening the stores over the same database, the probe dispatches both queued reports to a local callback and checks that each keeps its route. A new job for the cleared report uses the default.

Offline fault tests suppress the route snapshot or ignore the clear. Each fault returns HTTP 503 at `report-routing`, clears the scratch tables, settings and alarm, and allows a successful rerun. This check adds no catalog requests or inference and registers no schedules. It exercises manual queue storage and route resolution. Scheduler wake-up, deployed provider execution, and the private Telegram command require separate evidence.

To rerun only this check after deployment, use the authenticated checkpoint command above with `Accept: application/vnd.think-agent.models-smoke+json` and the deployed release in `If-Match`. The response contains the release and a `checks.models` verdict. HTTP 503 includes a fixed failure stage without catalog details. Private Telegram acceptance still needs to verify how the menu renders, callbacks reach the agent, and an authorized turn uses the selected settings. A paid fallback retry remains a separate acceptance check.

### Office document smoke

Deploy runs the Office document probe after the model settings check. To rerun
it alone, use the authenticated checkpoint command above with
`Accept: application/vnd.think-agent.documents-smoke+json` and the deployed
SHA in `If-Match`.

The Worker prepares two bundled, deflated fixtures through the same code as
private owner attachments. It compares the full prepared text for a DOCX with
Korean text in a paragraph and a table, and an XLSX with Korean values and sparse
cell coordinates. The XLSX comparison also checks that hidden worksheets,
formulas, and cached formula values are excluded. The Worker then changes
the CRC in both ZIP headers for one XML entry in each archive and checks that
the parser rejects both files.

HTTP 200 returns `{"release":"<release-sha>","checks":{"documents":"ok"}}`.
HTTP 503 returns the same shape with `"documents":"failed"`. Deploy records an
`Office document smoke` line in the production job log and step summary only
when the SHA and exact response shape match the HTTP status. A failed verdict
fails the deployment check. A mismatched release or invalid response also
fails the check and produces no Office verdict in the summary. The probe uses
no request body, owner files, storage, or external services.

Use the first successful production Deploy summary containing this line as
release evidence for the Office extraction check. [Office extraction issue](https://github.com/hyperlapse122/think-agent/issues/348)

Live acceptance still needs a real private Telegram attachment for each
format, a successful file download and delivery of a model summary, and an
owner check that the summary reflects the caption and document contents.

### Paged UTF-8 attachment smoke

Deploy runs the text attachment probe after the Office document check. To run
it alone, use the authenticated checkpoint command above with
`Accept: application/vnd.think-agent.text-attachments-smoke+json` and the
deployed SHA in `If-Match`.

The probe uses the existing isolated Skills smoke workspace and its
60-second cleanup alarm. It prepares a synthetic UTF-8 attachment larger
than the SDK's 256 KiB read page. The initial prompt includes the caption and
inbox path and omits the document body. The probe checks that an identical
replay succeeds and a same-size attachment with different contents at the
same path is rejected. It then compares the saved text, including the exact
opening and final markers, with the SDK's model-facing `read` results. It
follows the returned `nextOffset` and `nextByteOffset` for at most five reads
and clears the fixture storage after the run.

Owner attachments up to 8 KiB are inline. Larger attachments can be stored
up to 1 MiB per file, with at most 256 KiB per line. The probe tests the
stored-file path. It uses synthetic bytes and makes no model or Telegram
calls.

Deploy records `Text attachment smoke` in the job log and step summary after
it validates the release, HTTP status, and exact verdict. HTTP 200 requires
`{"release":"<release-sha>","checks":{"text-attachments":"ok"}}`. A matching
HTTP 503 with `"text-attachments":"failed"` fails the check. Invalid or
release-mismatched evidence also fails the check, with no verdict in the
summary. [Paged attachment smoke issue](https://github.com/hyperlapse122/think-agent/issues/355)

### Isolated web policy smoke

Deploy runs the authenticated web policy probe after the text attachment
probe. To run it on demand, use the checkpoint command above with
`Accept: application/vnd.think-agent.web-policy-smoke+json` and the deployed
SHA in `If-Match`. The request body and query string have no effect.

The existing conversation smoke Durable Object applies synthetic
`/web_tools` commands to its own storage. The probe checks that disabling
chat, report, or delegate hides both web tools in that context and keeps the
other two enabled. It calls tool handles built before disablement and
requires both to fail before reaching their local sources. It reopens the
policy over the same storage, rejects equal and older message IDs, and
restores the default policy. After restoration, the original exact URL
works, an ungranted URL fails before reaching the page source, and the
grant list stays unchanged. The fixture serializes runs and clears its
policy and URL grants on exit or after an interrupted run.

Deploy requires HTTP 200 and exactly
`{"release":"<release-sha>","checks":{"web-policy":"ok"}}` with the expected
SHA. A matching HTTP 503 with `"web-policy":"failed"` records the verdict and
fails Deploy. Deploy records validated verdicts as `Web policy smoke` in the
job log and step summary. Release mismatches, unexpected HTTP statuses,
and invalid responses fail the check without logging the response body.
Only an empty HTTP 412 triggers a retry, with at most three attempts in a
35-second window.

The tool bindings use local search and page sources, including on failure.
The probe covers saved policy, tool visibility, dispatch checks, and URL
admission. Telegram routing, turn classification, Code Mode, live providers,
and real model turns require separate evidence.

### Production fallback acceptance

The offline Worker test substitutes responses at the two AI binding calls. It exercises the production model factory, the Workers AI adapter and the status formatter on isolated SQL storage. A transient primary failure triggers one fallback. The test checks the stored model, input, cached input, output and price, then verifies the token and cost totals shown in status. It also checks that budget denial reaches neither provider.

Live acceptance remains pending under [#197](https://github.com/hyperlapse122/think-agent/issues/197). The owner authorized one Workers AI invocation with synthetic input and zero retries, outside recurring Deploy checks and the release evaluation ledger. The live operation must persist the claim before calling the provider, reject concurrent claims and replays across releases, and fail closed if the outcome is ambiguous.

### Page monitor history smoke

Deploy runs the shipped monitor schedule handler and history reader in a
dedicated `ConversationSmoke` Durable Object using synthetic observations and
local callbacks. It checks baseline, unchanged, failed, unconfirmed and
confirmed history entries. It reopens the monitor component against saved
state to retry an uncertain submission, checks replay and per-monitor
isolation, and verifies deletion. History must contain only the monitor ID,
UTC timestamps and expected outcomes. The fixture drops its tables after each
probe, with a cleanup alarm for interruptions.

To rerun the probe, use the authenticated checkpoint command with
`Accept: application/vnd.think-agent.monitor-history-smoke+json` and the
deployed release in `If-Match`. Deploy requires an exact release-matched
response, with HTTP 200 for `{"release":"<release-sha>","checks":{"monitor-history":"ok"}}`
and HTTP 503 for a failed verdict. The Deploy summary records only the
release and verdict. Live Telegram delivery, scheduler timing and external
page fetching require separate evidence.

### Conversation goal controls smoke

Deploy runs the goal probe in the existing isolated `ConversationSmoke` Durable
Object. The fixture uses synthetic conversations and the shipped owner command
admission, conversation selection and reset, and goal ledger. It checks
private-message admission, stale and replayed commands, goal count and budget bounds,
reservation and settlement replay, and the run and token stop reasons. It also
checks progress, start and cancellation confirmation, preserved charges after
cancellation, sibling isolation, and retirement of the reset generation. The
fixture removes its records and replay cursors before returning. A cleanup
alarm covers interrupted runs.

To rerun this probe alone, use the authenticated checkpoint command with
`Accept: application/vnd.think-agent.goals-smoke+json` and the deployed release
in `If-Match`. Deploy accepts HTTP 200 with
`{"release":"<release-sha>","checks":{"goals":"ok"}}`. HTTP 503 reports
`goals: "failed"`. Deploy validates the release and exact response shape. The
`Goal controls smoke` entry contains only the release and verdict.

The same verdict also requires the shipped `GoalRuns` and `Deliveries` code
to pass with deterministic model responses and local delivery callbacks. The
fixture verifies confirmed start, progress carried across two wakes, duplicate
suppression, criteria completion, budget refusal before dispatch, cancellation
and reset during execution, and recovery of an interrupted reservation. It
checks that each terminal goal sends exactly one local notice with the expected
reason and counts, and that retired work sends none.

The fixture uses only the smoke object's storage. It supplies wake occurrences
directly and substitutes local callbacks for the scheduler and Telegram. This
verifies deployed execution and delivery logic. Real scheduler timing, provider
billing, and Telegram receipt require separate evidence.

### Provider and delivery safety smoke

Deploy uses a dedicated `ConversationSmoke` instance to exercise the shipped
owner admission and delivery queue with synthetic identities and local callbacks.
It rejects the same sender on another provider and in a group, and accepts the
direct Telegram owner. A recipient change blocks dispatch, preview, and manual
resend. Restoring the original recipient restores the preview and allows exactly
one send. The fixture migrates unbound pending and sending rows and verifies
that they remain hidden and cannot be resent. Each run removes the queue and
its destination key. A cleanup alarm handles interrupted runs.

To rerun the probe, use the authenticated checkpoint command with
`Accept: application/vnd.think-agent.delivery-safety-smoke+json` and the
deployed release in `If-Match`. Deploy requires HTTP 200 and the exact response
`{"release":"<release-sha>","checks":{"delivery-safety":"ok"}}`. HTTP 503 reports
`delivery-safety: "failed"`. The Deploy summary records only the release and verdict.
This probe uses no real owner state or credentials. Telegram webhook delivery,
provider availability, and receipt require separate evidence.

### Direct command routing smoke

Deploy passes synthetic owner input through the shared command reply dispatcher
in a dedicated `ConversationSmoke` instance. Its text-only adapter records
ordered, bounded plain replies to a local DM and discards buttons. A typed
approval leaves a synthetic request pending. An injected failure on the second
part ends the send without replaying it or entering Telegram delivery recovery.
The fixture uses isolated approval tables and local callbacks. It drops the
tables after each run, with a cleanup alarm for interrupted runs.

To rerun the probe, use the authenticated checkpoint command with
`Accept: application/vnd.think-agent.command-routing-smoke+json` and the deployed
release in `If-Match`. Deploy requires HTTP 200 and the exact response
`{"release":"<release-sha>","checks":{"command-routing":"ok"}}`. HTTP 503 reports
`command-routing: "failed"`. The summary records only the release and verdict.
This probe uses no real owner data, model calls, or provider requests. Real
Telegram webhook delivery, formatting, and receipt require separate evidence.

### Recurring report proposal smoke

Deploy submits a synthetic owner turn to Think in a disposable Assistant facet.
The fixture checks the exact request, wall-clock time and time zone, conversation,
private Telegram destination, and tool and token limits in the approval notice.
It checks that a proposal alone creates no job, a rejected proposal stays rejected,
and one-time approval recovers after a restart even when its scheduled wake is lost.
It replays the approval and triggers the same occurrence twice, requiring one
tool-free model turn and one local delivery. Reset removes the proposed schedule
and invalidates both pending and previously used approvals. A cleanup alarm
deletes the facet and its storage if the request is interrupted.

To rerun the probe, use the authenticated checkpoint command with
`Accept: application/vnd.think-agent.report-proposal-smoke+json` and the deployed
release in `If-Match`. Deploy requires HTTP 200 and the exact response
`{"release":"<release-sha>","checks":{"report-proposal":"ok"}}`. HTTP 503 reports
`report-proposal: "failed"`. The summary records only the release and verdict.

The model and delivery callbacks run locally in the fixture. Live interpretation
of scheduling requests, wall-clock firing at a real due time, and Telegram
webhook delivery, formatting, and receipt require separate evidence.

### Releases

Before publishing, the live tool-choice check runs two page lookups and two controls with Claude Sonnet 5.6. Each lookup gets two model calls and each control gets one. The check counts the full prompt before each call and rejects estimates over 11,600 input tokens. It caps each response at 512 tokens and permits only five-minute cache writes.

The lookups use the production `web_fetch` tool in the release test Worker. The direct HTTP transport allows one unauthenticated GET per lookup to the public raw fixture at the release commit. It rejects redirects and checks the response against the synthetic fixture before passing it to the model. The answer sent to the fake Telegram transport must contain the admission marker and the exact source URL. After each lookup, a call to the same tool with the URL found only in the fixture must fail the saved grant check before either fetch path runs. This call uses no model generation. The release summary records the retrieval, marker, citation and isolation verdicts with provider accounting. The production smoke step covers deployed services separately.

All release evaluation scenarios share a $0.21 ledger. The four tool-choice trials run first, with up to six generations at $0.03412 each. The skill trial follows with up to two generations at $0.02996 each. The two memory trials each allow one generation with up to 13,000 input tokens and a $0.03762 reservation. The ledger permits one generation at a time. Every reservation prices the full input limit as five-minute cache writes and uses the request's output cap. If the remaining budget cannot cover the next reservation, the release check fails before making that call. Rates are [Anthropic's standard rates](https://platform.claude.com/docs/en/about-claude/pricing).

The skill trial imports a synthetic procedure through `/skills add` and approves it through `/skills approve`. An update with a second random label stays pending. The model must request the approved skill, receive the matching revision from the tool, and deliver its random label through Telegram. The first request must contain neither label, and every request must omit the pending label and description. The trial allows 11,600 input tokens and 96 output tokens per generation. Its evidence reports the release, date, model, verdict, load and isolation flags, request count, and provider accounting.

The memory trials send owner messages through the Telegram webhook with a fake Telegram transport and a local Second Brain fixture. The first trial requires a new random code in the retrieved context and in the delivered answer. The isolation trial puts its code in a different workspace and requires the model to answer `UNKNOWN` with neither code in its context. Each trial uses a fresh conversation. The release job summary records the commit, date, model, verdict, retrieval flag and spend for each memory trial. It omits the prompts, answers and fixture codes.

The correction trial follows the memory trials. The owner changes a synthetic preference in Telegram. The model gets one generation to save the replacement and deprecate the old note through codemode, then one to acknowledge the change. After a Durable Object restart, the owner asks in a new conversation. The next answer must cite the replacement from the configured workspace. The old preference, a decoy from another workspace, and the original exchange must stay out of that prompt.

The three correction calls allow 13,000, 13,600, and 13,000 input tokens and 176, 16, and 32 output tokens. Their reservations are $0.03426, $0.03416, and $0.03282. The owner message names both tools and their input fields so the model can write without a separate schema lookup.

The delegation trial runs last. The owner starts one background lookup in a named conversation, then switches to the main conversation. The child has read-only web tools and receives only the source URL granted for its task. A local page fixture supplies a fresh random code. The completion turn must receive the child's code and deliver it once to the owner in fake Telegram, labelled with the originating conversation. It allows three owner generations at up to 11,600 input tokens and 256 output tokens, plus two child generations at up to 2,000 input tokens and 128 output tokens. The shared ledger reserves $0.03156 per owner generation and $0.00628 per child generation. The trial also checks that the child recorded one successful `web_fetch` execution. The release report keeps the verdict for that check and omits the tool record itself. Dated release evidence also records the delegation, scope, result and delivery checks and provider accounting.

The release provider places a five-minute cache breakpoint on the last tool definition. The model gets the full tool list, system instructions, and messages. Requests with identical tools can reuse the prefix when retrieved notes or conversation context change, including after the correction restart. The provider reserves the full write rate even when it expects a hit. [Anthropic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)

On 2026-12-24, the previous seven scenarios spent $0.2079427 with a cold cache. The offline ledger replay for the eight scenarios committed $0.143258 across 13 generations with simulated hits on 8,500 or 9,500 tool tokens. A replay with every lookup missing stopped before the second skill generation. Deployment supplies the live cache usage and verdict. [Deploy 51489591260](https://github.com/hyperlapse122/think-agent/actions/runs/51489591260) · [Issue #165](https://github.com/hyperlapse122/think-agent/issues/165)

The ledger replaces a reservation with the reported cost after a complete Anthropic stream with usable input, cache-write, cache-read, and output counts. Failed generations and streams with missing usage keep the full reservation. The workflow summary shows `reserved`, `actual`, and `committed` in nanodollars for each generation. An `actual` of `null` means the ledger retained the estimate. The ledger applies to one evaluation run. Anthropic's preflight token count can differ from billed input, so the budget is a release estimate.

[Changesets](https://changesets.dev) decides the version of `@h82/agent`, which is the version of the product. It follows [Semantic Versioning](https://semver.org).

1. In a pull request that changes the agent, run `pnpm changeset`, choose the bump and describe the change for the owner. Commit the file that it writes to `.changeset`. For a change that needs no release, run `pnpm changeset --empty`. CI fails without either.
2. Merge it. `deploy.yml` runs the checks, creates the tag and the release, then deploys.

`infra/scripts/release.sh` takes the current version from the last tag and applies the changesets that the tag's commit lacks. Released changesets stay in `.changeset` and don't count again. You can delete them in any later pull request. The version in `apps/agent/package.json` stays `0.0.0`, and the releases are the changelog.

| Bump | Use it for |
|---|---|
| `major` | A change that needs work from the owner, or that a rollback can't undo |
| `minor` | A new feature |
| `patch` | A fix or any other change |

Every merge to `main` deploys, also one without a release. If the deployment fails, the release stays: run the failed job again, or fix it in the next release. `/status` and `/healthz` report the commit.
