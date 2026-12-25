# ADR 5. Check one workspace file without a model

Status: owner scope approved on 2026-12-25. [Issue #392](https://github.com/hyperlapse122/think-agent/issues/392)
covers the original design. [Issue #446](https://github.com/hyperlapse122/think-agent/issues/446)
covers the host grant and file checks. Activation requires the separate Think
approval, scheduling and Telegram delivery integration.

## Current boundary

[Assistant](../../apps/agent/src/assistant.ts) combines Think scheduled tasks.
[Monitors](../../apps/agent/src/monitors.ts) register recurring handlers, read
pages and call `startTurnIn` on change. A report also invokes a model. A token
cap cannot make either path model-free. Use the same scheduler with a separate
handler, following Think 0.26.0's `getScheduledTasks()` contract over
[Agents scheduling](https://developers.cloudflare.com/agents/api-reference/schedule-tasks/).

Running a saved script through [Code Mode](../../apps/agent/src/codemode.ts)
would expose discovery, nested tools and shared script storage. Its defaults
(60 seconds, 32 MiB, 50,000 interrupt budget and roughly 10,000 output tokens)
limit work but cannot prevent disclosure. In [#377](https://github.com/hyperlapse122/think-agent/issues/377)
workerd printed guest input via stdout, stderr and exceptions despite bounded
host errors. Catching exceptions, replacing console or filtering logs cannot
establish isolation. Keep plugin registration and invocation disabled.

## Proposed first job

Ship one reviewed host script, `fileChanged(previous, current)`, that compares
two revision digests and returns a boolean. The only selectable operation is
this comparison. No uploaded JS, expressions, templates, network, model tools
or guest runtime. This detects revisions, including metadata changes. Polling
can collapse several edits into one alert.

1. A private owner command selects one canonical workspace path. Apply the
   [delegated file](../../apps/agent/src/delegate-files.ts) check-mode rules
   on every read, including directory traversal checks, a single-link regular
   file, the 8 KiB bound, text and secret checks, and inode revision. Keep
   only the SHA-256 revision. Never expose bytes to the script. Bind the grant
   to the selected inode and path. Pause on replacement or failed validation.
2. Show the owner the exact path, identity, operation and version, hourly
   cadence, expiry (seven days), destination (private owner Telegram) and
   literal output, for example “Watch 12 changed.” Explain that timing reveals
   activity. Park a Think `action()` with required approval and
   `kind: "durable-pause"` using the local adapter pattern in
   [delegated edit approval](../../apps/agent/src/delegate-edit-approval.ts).
   Keep the adapter local through approval and rejection continuations.
   Think can continue automatically and retry interrupted execution. Bind the
   single-use call to owner, conversation, proposal digest and generation.
   Revalidate the exact selection and expiry in execute. Atomically consume
   the proposal and install its baseline once. Replay returns the receipt.
   Denial, stale callbacks and expired proposals grant nothing.
3. The owner authorized the exact scope on 2026-12-25. Each Think approval
   covers one canonical workspace file, checked hourly for up to seven days,
   with a fixed, content-free notice to the owner's private Telegram chat.
   Replacement, revocation and expiry end that grant. Require fresh approval
   to start again. Existing delegation and URL grants cannot authorize it.

## Host grant and file checks

The [host store](../../apps/agent/src/watchdog.ts) is scoped to the owner's
Workspace SQLite database. Selection captures the canonical path, parent
and file inodes, and the file's VFS revision without reading content.
The future Think adapter must bind that selection and the expiry to a single
approval and consume it atomically with baseline installation. A persisted
epoch invalidates earlier selections when a grant is installed or removed.

Baseline and sample reads validate the path and identity before reading,
inside the same synchronous VFS transaction. Computer bypasses the path
cache in that transaction. Samples reuse the delegated check rules for
file type, link count, size, UTF-8 and secret checks. The store retains the
SHA-256 revision and returns fixed outcomes. The first sample is due one
hour after installation. A delayed check skips earlier slots, and a check
at expiry performs no read. An invalid path, replacement or unsafe content
ends the grant immediately. Three consecutive byte-read errors also end it.
The store drops the path and revision when it removes the grant.

## Proposed scheduling and delivery

A `Watchdogs` store in Assistant SQLite owns one active row per owner.
Register `watch-<id>-<generation>` via `schedules()` and reconcile after
changes and on recovery. The callback carries only identity. Claim each
hourly slot once with a conditional update before reading. Skip missed slots
and concurrent duplicates. A crash after claim costs one sample. Retry
transient read failures next hour and pause after three consecutive failures.
Keep only the latest slot, failure count, sequence and one 32-byte cursor
alongside the approved configuration. Never log paths, digests, file text or
raw errors. Use fixed status codes.

For a change, compare the expected slot, cursor, active generation and expiry
again in one synchronous storage transaction. Advance the cursor and sequence
and insert one pending alert keyed by `watch:<id>:<generation>:<sequence>`.
Roll back both on insertion failure. A sequence distinguishes A→B→A→B and
survives queue cleanup. An unchanged sample resets failures without delivery.

[Deliveries.enqueue](../../apps/agent/src/deliveries.ts) currently inserts
and then awaits launch. Extract its synchronous insert for that transaction,
then launch after commit. Keep one queue. A pre-commit crash leaves the old
cursor. After commit, `Deliveries.resume()` can recover a missed launch.
Block new samples while an alert is pending or sending to bound backlog.
Preserve the queue's retry limit for explicit rejections (fail on the fifth
or a wait over one hour). Recovery from `sending` marks the outcome uncertain.
Never automatically resend an ambiguous post. Failed or uncertain alerts
remain available for owner review. Cursor advancement means queued, not read.

Revoke by invalidating the generation and cancelling pending alerts together
before reconciling schedules. Apply the same invalidation on expiry or pause.
Check the grant on manual resend and every send attempt, including after
`storage.sync()` immediately before Telegram dispatch. Suppress stale work
even if the schedule survives. An already issued request cannot be recalled.
Delete the path and cursor on revocation. Never reuse job IDs.

One hourly job permits at most 168 scheduled reads per grant plus setup.
SQLite, wakeups and Telegram retries still cost work. No tick, failure,
delivery or recovery starts a chat, report, embedding or model fallback.

## Offline acceptance for a future implementation

- Drive a fake clock and local approval adapter through denial, expiry,
  replay, restart and grant changes. Fail on any provider call or turn from
  a tick. Assert zero token deltas and zero model requests throughout.
- Use synthetic files for baseline, unchanged, repeated transitions, links,
  inode swaps, oversized input and read failures. Capture stdout, stderr,
  exceptions and outgoing payloads outside the runner. Prove capture with
  positive controls, then require no input markers and only fixed alerts.
- Reopen scratch SQLite at claim, insert rollback, commit before launch and
  send before acknowledgement. Race duplicate ticks and revocation against
  retries and resend. Assert one row per change, bounded state, no stale
  dispatch and no second send after an uncertain result.
