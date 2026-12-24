# Threat model for unattended agent powers

This model covers unattended runs, delegated work, plugins and a future shell sandbox. It describes the current boundary and requirements for new powers. It does not establish that proposed controls are implemented.

## Assets and trust boundaries

The owner controls the agent through authenticated channels. The Worker checks the Telegram secret and sender before forwarding a message to the Assistant. Assistant state, Second Brain data, credentials, workspace files, model budget and external services are assets. External pages, tool results, MCP servers, skill files and memory entries can contain attacker-controlled instructions. A model response is not authorization. Scheduled and event-started work has no owner present to resolve an unexpected request.

Named conversations share Assistant files, budgets, approvals, schedules and deliveries. A conversation boundary therefore does not itself isolate those shared resources. Delegates run separately with a fixed tool set and share the parent run's budget. Current delegates cannot use MCP. MCP tools are disabled until enabled individually. Trusting an MCP tool permits immediate calls, and changes to its schema or description require renewed permission. Skills from MCP are separately enabled and changed files are refused. These controls do not make a server's output trustworthy.

## Existing execution authority

Scheduled reports, task-mode owner events and changed-page monitors start normal unattended agent turns. Monitor prompts mark the changed page text as data, an instruction that does not itself prevent prompt injection. They inherit shared tools, including workspace access and JavaScript execution, MCP tools in auto mode, and the automatic Second Brain operations, including writes and notifications. Other Second Brain operations and MCP tools in ask mode require approval. Ordinary reminders and notify-mode events deliver text instead of starting a turn. Event ingress accepts a configured shared secret, so possession of that secret authorizes task requests. It validates and deduplicates event IDs within a limited window. It is a separate trust boundary from Telegram sender authentication.

The existing workspace `exec` runs JavaScript through the Computer SDK. A container-backed shell is a future power and its isolation must be assessed separately. Chat clients are read-only connections for methods, preventing them from approving their own actions.

Browser use requires an active grant in the same conversation. Owner-started turns can use that grant. For an unattended turn, approving `browser_open` allows only the immediate continuation to use the browser. That permission ends when the turn finishes or pauses again. Only owner-started turns can change `SOUL.md`. A browser approval cannot confer that authority, and older approval records with ambiguous origins cannot establish it.

Only turns started by the owner can create, pause, resume or delete monitors and schedule or cancel reminders and reports. Task events, scheduled reports and monitor checks can list jobs but cannot change them. Existing jobs continue to run. After a pause, the tools check the original turn’s authority again. Approving an unattended action, including browser access, does not grant permission to change jobs. The tools check who started the turn. The model must still identify an explicit request from the owner.

A report attachment stores a local skill name and exact approved revision. The scheduler passes that identity in server-authored submission metadata. The turn checks the revision and scans the skill before model calls and tool dispatch. If the revision becomes unusable while an action waits for approval, the agent cancels the action before it runs and tells the owner. An approval continuation reads the attachment from the original report submission. The normal report tool and approval rules apply throughout.

Think persists and resumes paused actions. The application accepts a single Telegram decision within a 24-hour deadline. A later approval scan schedules rejection of expired actions. Delegate results are marked as data before a normal-tool continuation combines them, but this instruction does not itself prevent prompt injection.

## Dispatch refusals

| Request | Refusal and recovery |
| --- | --- |
| Change `SOUL.md`, schedule or cancel a reminder or report, or create, pause, resume or delete a monitor | The turn must have started with the owner. Main and named conversations check at execution. A decision continuation can carry owner authority only after a recorded approval or rejection in that conversation, with an unambiguous owner origin. Start an owner turn to request a change. |
| Use the browser | The turn needs browser access before dispatch can use an active grant in its conversation. An unattended turn gets that access only in the continuation of an approved `browser_open`. Request a session in the conversation where it will be used. |
| Call a parent-only tool or resolve a parent approval as a delegate | Delegates have their own tool set with workspace tools, web access scoped to their supplied URLs or search results, and Second Brain reads when configured. They inherit neither the parent's MCP permissions nor its pending actions. The normal turn that combines their results runs with unattended authority. |
| Dispatch a parked action | The scheduled decision must match the recorded execution, conversation and decision state. Think resolves the pending action. If it expired or the conversation was reset, ask for the action again. |
| Dispatch an MCP action | A tool must be enabled and match the current server and definition. A resumed MCP action must also match the approval's server, definition, grant and input, even if the tool now runs automatically. If the tool is unavailable, reconnect or review its permissions. If the approval is stale, make a fresh request. |

Unattended turns can read the job lists and use the shared tools within their existing limits. MCP tools in ask mode and Second Brain operations outside the automatic list require their own approval in unattended turns. Browser access is scoped to the approved continuation as described above.

## Delegated workspace files

Only a direct, authenticated private Telegram `/delegate_files` command can select files. The model's `delegate` tool cannot select files or request `workspace_read` on its own. Each selection is bound to one task and the open conversation. Siblings receive their own selections. File tasks have no network, memory, skill, workspace mutation or nested delegation tools. Explicit check tasks use the restricted execution path below. The result-combining turn for this work has no tools.

The parent validates canonical paths, rejects hidden and credential paths, checks every directory component and accepts only regular, singly linked UTF-8 Markdown or text files within the size cap. It scans paths and contents for credentials and prompt injection, and labels accepted content as untrusted data. The delegation record stores exact paths and revision fingerprints. A successful read sends file text to the delegate's model and can put it in the delegate's tool history and result. Scanning cannot identify every secret or instruction.

The parent rechecks revisions before launch, model calls, reads, result acceptance and continuation. Editing, replacing or deleting a selected file makes its grant unusable. A conversation reset or `/delegate_files revoke WORK` invalidates the original selection and its follow-ups. Revocation cannot recall content already sent to a model or delivered. Telegram retries reuse the recorded work or refusal, including after a conversation change.

An authenticated private command can also designate one selected file per task as an edit target. The child returns a bounded replacement as data. The parent validates and stores it separately per task. The result-combining model receives status without the draft. A local Think turn parks the one-time `action()` without sending source or draft contents to a model. The owner sees the exact current and proposed text in private Telegram. The approval binds the parked call to the originating conversation, task, target, source revision and exact replacement.

Before writing, the parent checks the recorded owner decision, current selection, revocation, cancellation, reset, file safety and permissions. The local Workspace inode revision detects successive writes even when timestamps and bytes match. The parent compares the revision and commits the replacement and receipt in one Durable Object SQLite transaction. Competing approvals for the same source revision can commit only once. Recovery and replay use the persisted receipt, which records the changed path and task without file contents. The preview and result use the existing delivery queue and its uncertain-send reconciliation.

A check task permits one catalogued check from the direct owner command. The parent claims it once in SQLite and revalidates the grant and revisions before releasing the copies and when recording the outcome. The checker runs fixed JavaScript in the existing Computer SDK Dynamic Worker backend with a fresh read-only root, no configured modules or environment bindings, and egress disabled. File copies enter as bounded in-memory data. The checker returns a boolean and emits no file contents. A parent receipt records the outcome and the child tool history records the actual invocation. Neither record contains the copies.

The backend uses a CPU limit, a wall-clock timeout, bounded input and output, and fail-on-interruption mode. Cleanup discards SDK execution records after the tool call. The SDK persists output before application filtering, so this boundary requires fixed code with a boolean result. Arbitrary JavaScript is unavailable. Restart after claim fails closed without replaying the check. The same delegation model budgets still apply.

## Reusable MCP approvals

The Telegram owner can save an exact ask-mode approval when deciding an action from an owner-started turn. **Allow in this conversation** lasts until reset or revocation. **Allow always** applies across owner-started conversations and survives reset. Both survive a restart. The owner can list and revoke them through the authenticated Telegram webhook.

A saved approval stores an owner-bound keyed fingerprint of the existing MCP approval target. That target covers the server, sign-in and permission generation, tool definition, and exact arguments. The list includes the server, tool, scope, and ID. It omits arguments and fingerprints. Think still stores the pending action input for the original approval.

The agent checks refusal and grant scope after resolving the connection and again before the transport sends the call, including on SDK retries. Reset invalidates a call already preparing to dispatch in that conversation. Revocation invalidates the selected approval before dispatch. Neither can recall a call already sent. A tool in auto mode still follows its configured permission. Delegates and unattended turns cannot use a saved approval.

## Threats and required controls

| Threat | Required boundary and verification |
| --- | --- |
| A page, memory entry or skill directs the model to leak data or use a tool | Treat retrieved text as data, scan instruction-bearing files and entries, and test an injected instruction across each ingestion path. Scanning is defense in depth, not an authorization decision. |
| An unattended run or delegate invokes a destructive external action | Define allowed unattended operations explicitly. Deny other operations or pause with Think `action()` for owner approval. Test denial for each new power and ensure a delegate cannot acquire broader authority than its parent. |
| A plugin changes behavior after authorization | Bind approval to server identity, tool schema and relevant content. Revoke or reapprove on change. Test replacement, revocation and failed authorization. |
| A shell escapes isolation or accesses credentials | Before enabling a container backend, define filesystem, network, process, credential and resource boundaries. Deny ambient secrets and uncontrolled host access. Test isolation, egress and cleanup on failure and restart. |
| A secret appears in a tool result, log, memory or skill | Redact at each output and persistence boundary. Test representative secrets and failure paths without logging the test values. Redaction cannot guarantee detection of every encoding. |
| A retried action performs an external side effect twice | Persist operation identity and outcome and make retries idempotent where the destination supports it. Where outcome is uncertain, stop automatic retries and expose reconciliation to the owner. |
| A broad approval survives longer than intended | Scope grants to the operation and principal, make duration visible, support listing and revocation, and enforce an unconditional deny list before grants. Test expiry, concurrent use and revocation. |
| Work consumes excessive budget or stalls indefinitely | Bound time, concurrency and spend, including delegated work. Record outcomes without storing sensitive contents. Test limits and recovery after interruption. |

## Current limits and rollout

These approvals are not a general persistent grant and deny policy. Background Telegram delivery can become uncertain after interruption and requires owner reconciliation. The shell sandbox and general plugin model are future powers, so their protections must be implemented and tested before they are enabled. No threat model alone grants permission to ship those powers.

For each new power, document its external effects and data flows, add denied-case and recovery tests, verify approval and delivery guarantees, and check the deployed behavior. Revisit this model when a trust boundary or execution environment changes.
