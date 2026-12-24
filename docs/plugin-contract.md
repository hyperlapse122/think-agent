# Plugin tool contract

The offline manifest and payload validators are available today. Registration and invocation are proposed in [ADR 4](adr/0004-plugin-isolation.md).

## Check a manifest offline

From the repository root after installing dependencies, run:

```sh
node scripts/validate-plugin-manifest.mjs ./manifest.json
```

The command reads regular files and exits with status `0` if all supplied files pass validation, `1` if validation fails, or `2` for usage and file errors. Diagnostics omit submitted contents and paths. The check requires no network or credentials. Tool-name collisions are checked at registration, when the host has the list of existing tools.

A valid word-count manifest:

```json
{
  "id": "word-count",
  "version": "1.0.0",
  "description": "Count words in a supplied string.",
  "capabilities": ["transform"],
  "input": {
    "type": "object",
    "properties": { "text": { "type": "string", "maxLength": 1024 } },
    "required": ["text"],
    "additionalProperties": false
  },
  "output": {
    "type": "object",
    "properties": { "count": { "type": "string", "minLength": 1, "maxLength": 4 } },
    "required": ["count"],
    "additionalProperties": false
  }
}
```

IDs start with a lowercase ASCII letter, use lowercase ASCII letters and digits separated by single hyphens, and have at most 57 characters. Schema field names start with an ASCII letter and can then use ASCII letters, digits, underscores, or hyphens, up to 64 characters total. The names `__proto__`, `constructor`, and `prototype` are reserved. Versions are nonblank single-line strings, and descriptions are nonblank plain text.

Each input and output schema has exactly the four object keywords in the example. `required` lists each property exactly once. Each field schema has exactly `type: "string"`, a required integer `maxLength` from 0 through 8192, and an optional integer `minLength` from 0 through `maxLength`. String lengths count characters under JSON Schema. The separate 8 KiB UTF-8 limit also applies to each complete JSON input or output when the host invokes a plugin.

## Check input and output examples offline

Save the word-count manifest above as `manifest.json` and create example files. Either fixture flag can be used independently.

```sh
printf '%s\n' '{"text":"two words"}' > input.json
printf '%s\n' '{"count":"2"}' > output.json
node scripts/validate-plugin-manifest.mjs ./manifest.json --input ./input.json --output ./output.json
```

Each example must contain exactly the declared fields, all with string values. Lengths count Unicode code points and include both bounds. The checker rejects malformed UTF-8, invalid JSON, unpaired surrogate escapes in strings, and duplicate keys, including keys written with different escapes. Each file has its own 8 KiB limit measured on the original bytes, including JSON syntax, whitespace, and escapes.

Worker consumers can call `validatePluginManifest(bytes)` from `apps/agent/src/plugin-manifest.ts`, then pass its validated manifest to `validatePluginInput(bytes, manifest)` or `validatePluginOutput(bytes, manifest)`. Pass the original UTF-8 bytes for each file so both the byte limit and duplicate-key check apply. Successful payload validation returns the validated string fields.

## Registration

The owner registers one self-contained JavaScript module and one manifest through a trusted host interface. Only the host stores the module and computes its digest. The registry starts each revision disabled.

| Manifest field | Accepted value |
| --- | --- |
| `id` | A unique lowercase slug. The host reserves the tool name `plugin_<id>` and rejects collisions. |
| `version` | A nonempty release string. The host binds it to one module digest and manifest. |
| `description` | Plain text for owner review. The host controls the model-facing description. |
| `input`, `output` | Closed JSON object schemas with required, bounded string fields. No references or extra properties. |
| `capabilities` | Exactly `["transform"]`. The plugin can read the approved input and return one result. |

The host rejects missing or unknown fields, duplicate keys, unsupported schemas, and invalid modules. Validation never imports the module into the host. For example, a `word-count` tool can accept `{"text":"two words"}` and return `{"count":"2"}`. A request for network access fails registration.

## Invocation

1. The owner enables a revision for one interactive conversation. The host exposes it only there. Scheduled runs, delegates, Code Mode, and MCP get no route to it.
2. The host validates the input and checks the current grant. A Think `action()` with `kind: "durable-pause"` requires owner approval for every new call. The owner sees the tool, revision, capability, and exact input.
3. Following the [MCP approval pattern](../apps/agent/src/mcp.ts), the approval hook parks a host-generated decision ID with the validated input. It binds the owner, conversation, request, tool call, module and manifest digests, grant generation, and approval expiry. The model cannot supply these fields.
4. On resume, the host checks the parked binding against the current registry and caller before execution. Denial, expiry, a missing binding, or any mismatch ends the call without loading code.
5. The host sends a synthetic POST request to the isolated Worker's default fetch handler. Only the JSON input travels in the body. The host forwards no inbound headers, credentials, history, bindings, or storage handles.
6. The host accepts only a successful JSON response that matches the output schema. It treats the result as untrusted tool data. Response headers, redirects, logs, and exception text never become commands or messages.

## Limits and failures

The proposed defaults cap the module at 64 KiB and the manifest, input, and output at 8 KiB each, measured in UTF-8. The host checks byte counts before parsing and stops reading oversized streams. It admits one active invocation per conversation.

The loader sets `cpuMs: 10` and `subRequests: 1` per invocation. Egress stays disabled independently of the quota. The host stops waiting after two seconds, cancels the response stream, and discards late results. These starting values need fixture tests. Limit violations, malformed responses, and worker failures return a bounded host error without raw plugin data.

## Replay and delivery

The action uses the parked decision ID as its explicit `idempotencyKey`. Think can replay a settled result without executing the module again. A crash before settlement can repeat computation. The plugin has no external effects to repeat. A fresh request needs a new decision, even for identical input.

The host checks the grant again before accepting a result. The normal turn owns the reply. The [delivery queue](../apps/agent/src/deliveries.ts) deduplicates the same `Outgoing.key` for that turn. An uncertain Telegram send stays uncertain for owner resolution. Resending a reply never invokes the plugin.

## Revocation and removal

Disabling a revision advances the grant generation and hides the tool. The host rejects pending decisions and drops late results. Re-enabling requires a fresh grant. Replacement starts disabled, even when only the schema changes. Removal also deletes the registered module and manifest. A new registration cannot reuse an old generation. Previously delivered messages and settled turn records follow normal retention.

## Verification before rollout

The [local results](adr/0004-plugin-isolation.md#local-verification) cover the transform and selected isolation boundaries. Plugin registration and invocation remain disabled. The table describes the required rollout evidence, including host integration and log isolation.

| Scenario | Required observation |
| --- | --- |
| Enable the word counter and approve one call | Only the selected conversation sees it. The result is `{"count":"2"}`. |
| Request an unknown capability, collide with a tool, or forge approval fields | The host rejects the request before execution. |
| Seed fake secrets and store values, then inspect bindings, headers, logs, and a second invocation | No ambient value or previous module state crosses the boundary. Plugin logs cannot export input. |
| Attempt HTTP and TCP to local sentinels | Both calls fail. Neither sentinel receives traffic. |
| Deny, expire, disable, replace, or remove while parked | The module never starts. Reinstalling the same bytes leaves old approvals invalid. |
| Revoke during execution, loop forever, stall, stream excess bytes, or return invalid JSON | No late or invalid result reaches the model. A subsequent valid call can run. |
| Resume twice, crash before settlement, or lose the send acknowledgement | Settled replay skips execution. Recovery produces at most one queued reply per turn. An uncertain send causes no automatic resend. |
