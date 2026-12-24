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

[Worker limits](https://developers.cloudflare.com/dynamic-workers/usage/limits/) bound CPU and subrequests. A host deadline bounds how long the caller waits. It cannot guarantee immediate termination or set a private heap limit.

## Local verification

Run the local Worker tests under a Node process that captures stdout and stderr separately:

```sh
node --test scripts/plugin-disclosure.test.mjs
```

The test project uses its own loader, synthetic bindings, and HTTP and TCP sentinels on `127.0.0.1`. It loads no deployment configuration or remote bindings. Only fixed fixture source is passed to `LOADER.load()`.

| Boundary | Local observation |
| --- | --- |
| Input and result | The documented word counter returns `{"count":"2"}` on fresh loads. Invalid input is rejected before the fixture loads. Duplicate output keys, oversized streams, unsuccessful responses, and exceptions produce bounded fixture errors. |
| Host data and authority | The fixture sees empty handler and imported binding sets, no host callback or storage handle, and no seeded global or environment values. Its synthetic request carries JSON framing headers. Explicitly passing the fake secret, service, and inbound headers makes them observable, and the host can read the seeded storage value. |
| Module state | A second fresh load starts with a clean module counter. Reusing a single stub exposes the counter change. |
| HTTP and TCP | With `globalOutbound: null` both operations fail and the listener counters stay unchanged. Omitting that option with the same probe and limits reaches each listener exactly once. |
| Logs | The local runner prints the input-derived `plugin-isolation dynamic stdout synthetic log-marker` and `plugin-isolation dynamic stderr synthetic log-marker`. It also prints `Error: synthetic-exception-marker` from a guest that throws its input. The fixture's validated result carries none of those strings. |

Local results apply to these fixtures and the installed runtime. They do not establish production telemetry routing or suppression, general isolate security, CPU or subrequest limit enforcement, deadline or termination behavior, or memory limits. Approval, revocation, replay, and delivery still require host integration and verification. Log isolation failed locally. Keep plugin registration and invocation disabled until log and exception disclosure is prevented and the remaining rollout boundaries in the [contract](../plugin-contract.md#verification-before-rollout) are verified.

## Disclosure experiment for #377

Cloudflare's [Dynamic Workers observability guide](https://developers.cloudflare.com/dynamic-workers/usage/observability/) describes runtime collection of console calls, exceptions, and request metadata. Tail Workers receive already collected events. The installed Workers types (5.20261216.1) expose `tails` and `streamingTails` on `WorkerLoaderWorkerCode` with no documented switch to prevent collection. Local workerd (1.20261216.1) printed all three controls with both destinations omitted and outbound traffic denied. Replacing console methods or filtering forwarded logs cannot guarantee suppression of runtime diagnostics. Catching the failure at the host already proved insufficient.

The [test-only alternative](../../apps/agent/test/plugin-isolation.test.ts) accepts one literal operation, `word-count`. Trusted code validates the input, counts whitespace-separated words and validates the result. No plugin module loads and no operation or input becomes executable code. Adding another operation would require a reviewed host change. This experiment leaves the proposed plugin contract and product policy unchanged.

The [parent test](../../scripts/plugin-disclosure.test.mjs) requires the guest controls above and a host completion message with test logging enabled. It checks both streams for distinct synthetic markers from a successful two-word count, a schema rejection and a rejected JavaScript-shaped operation. None appeared. This covers those local paths only. Arbitrary JavaScript still lacks a verified way to prevent disclosure. Production telemetry, resource limits and the host lifecycle checks above remain open for rollout.
