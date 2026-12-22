# Personal agent release

Baseline 40bb6b8. The Worker accepts a secret-bearing Telegram POST, filters private owner
messages, grants exact links from text or captions and forwards the original body to
Assistant/main. Think owns conversation self, streaming and compaction at 60k tokens.
Anthropic runs via AI Gateway. Search grants fetch rights. Second Brain runs through
codemode and a configured memory outage stops the turn. Keep these regression cases in
the Worker suite. Terraform consumes the built Worker.

## Release plan and feature matrix

Each row is a review unit. Base independent rows on refactor/agent-platform and dependent
rows on their predecessor. Reference source inventories are being prepared separately.

|PR|Baseline|Target and acceptance test|Depends on|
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
  Worker --> Channels
  Worker --> Runtime
  Runtime --> Models
  Runtime --> Extensions
  Worker --> Think
  Worker --> MCP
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

Integration branch published. Baseline passed all 32 tests. Source comparisons in progress.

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
