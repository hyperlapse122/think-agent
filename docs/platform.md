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
