# Agent extensions and skills

## Register a plugin

The `extensions` tool discovers installed actions and their input schemas.
Call it with `{"request":{"operation":"discover"}}` to list them, then
`{"request":{"operation":"invoke","action":"research.search","input":{"query":"example"}}}`.
The research plugin also exposes `research.read`, which inherits the exact URL
allowlist used by `web_fetch`.

1. Implement or reuse a reviewed host tool with an input schema. Keep its
   credential and binding access inside the host adapter. Validate resource
   access there on every call. Honor the abort signal for external operations.
2. In `Assistant.getTools()`, supply only the individual host tools available
   to the extension registry. Add a manifest in `src/extensions.ts` with a
   unique plugin name, description, and action-to-capability map. The host
   resolves each action against its explicit capability set. Missing tools and
   tools with approval requirements are filtered out of dispatch and discovery.
3. Add Worker coverage for a successful call and its denied boundary.

A manifest is declarative and ships with the Worker. It receives no Worker
bindings, credentials, workspace access, or Second Brain access. Installation
requires a reviewed code change and deployment. The dispatcher validates inputs
against the host schema and supplies a 20-second cancellation signal. Host
adapters are responsible for honoring that signal. Existing direct tools
remain available to the assistant under their existing policy.

## Review skill changes in Telegram

The assistant can use `skills` to list active procedures, read one on demand,
or propose a complete replacement with a reason. Ask it to propose an
improvement after testing a workflow. Store durable user facts, preferences,
and project knowledge in Second Brain. Skills are short procedural text.

- `/skills pending` shows pending proposal IDs.
- `/skills review ID` displays the full proposal and its reason.
- `/skills approve ID` activates the proposal if its base revision still matches.
- `/skills reject ID` removes a pending proposal.
- `/skills undo REVISION` takes the current revision ID and restores the previous
  procedure as a fresh revision, or deactivates the first revision.

Only the authenticated owner in a private Telegram chat can use these commands.
Commands bypass model inference. Approvals and undo persist in the assistant's
Durable Object and apply to subsequent skill reads. Tool results already sent
to the model can remain in conversation history. Skills supply text only,
and change neither host grants nor executable code. The store accepts up to
10 pending proposals and 64 revision records before requiring maintenance.
An additional 64 records are reserved for undo.
