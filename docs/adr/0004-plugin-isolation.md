# ADR 4. Run plugin tools in separate Dynamic Workers

Status: proposed, 2026-12-25. No plugin runtime ships with this decision.

## Context

[Assistant.buildTools](../../apps/agent/src/assistant.ts) gives trusted tool factories access to the environment, grants, and workspace. Loading third-party code there would let it bypass the grant check. A TypeScript interface cannot constrain code in the same Worker.

[Code Mode](../../apps/agent/src/codemode.ts) already runs scripts in an inline sandbox. Its adapter supplies nested tools, discovery functions, and a copy of the script store. Reusing that adapter would give a plugin access beyond its declared input. A separate inline adapter would also need its own controls for host callbacks and resource use.

## Decision

Use the existing [LOADER binding](../../apps/agent/cloudflare.config.ts) to load a fresh Dynamic Worker for each approved invocation. Keep registration, approval, and delivery in the host. The plugin computes a JSON result. The [capability contract](../plugin-contract.md) defines the only data it can exchange.

Use `LOADER.load()` with a host-selected compatibility date, a single JavaScript module, an empty `env`, and `globalOutbound: null`. Pass no service references, tails, or compatibility flags. Cloudflare documents [explicit bindings](https://developers.cloudflare.com/dynamic-workers/usage/bindings/) and [egress control](https://developers.cloudflare.com/dynamic-workers/usage/egress-control/) for both HTTP and TCP. A fresh load avoids sharing a named worker's module state across calls.

## Consequences

Each call pays the cost of loading code. Plugins can transform supplied data but cannot look up a record or send a message. Any future host operation needs a separate decision about permissions and recovery after a crash.

[Worker limits](https://developers.cloudflare.com/dynamic-workers/usage/limits/) bound CPU and subrequests. A host deadline bounds how long the caller waits. It cannot guarantee immediate termination or set a private heap limit. Treat plugin logs as a possible disclosure channel. Keep secrets out of inputs and verify log isolation before enabling plugins. If the runtime cannot enforce the contract, leave registration off.
