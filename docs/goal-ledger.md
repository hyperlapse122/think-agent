# Goal ledger integration

`GoalLedger` stores cumulative state for a goal across execution runs. It lives in the
owning Durable Object's SQLite storage. Use it alongside the existing run/day
guards, model accounting and tool permissions.

1. On startup call `setUp()` and `recoverInterrupted()` before handling requests.
   Recover only after prior executors can no longer start work using their
   old claims. Recovery closes active occurrences and retains their run and
   token charges. A goal with budget left can accept a new occurrence.
2. Derive the conversation scope from authenticated routing. Use a stable ID
   for the lifetime of the conversation, including a generation if the name
   can be reused. Cancel old goals before resetting or deleting that scope.
   `create` fixes the criteria and both budgets. Replaying the same definition
   is safe. A terminal goal stays in storage to reject old requests.
3. Give each logical run a stable occurrence ID and reuse it on delivery or
   callback retries. Dispatch only on `claim(...) === "claimed"`, after the
   claim is durably committed and with the existing execution permissions.
   One occurrence per goal can hold a reservation. An oversized reservation
   is refused without using a run slot, so a smaller request can still fit.
4. Reserve for the whole occurrence, including every attempt, fallback and
   auxiliary call charged to it. Enforce that reservation before individual
   calls alongside the existing guards. Settle with the sum of reported input
   and output tokens across the occurrence. Cached input counts in full. Mark
   partial usage `incomplete` and supply any known subtotal. Missing or invalid
   usage retains the reservation. Partial usage charges the greater of the
   known subtotal and the reservation. Complete usage replaces the reservation
   once. An observed overrun of the goal's budget is recorded and stops the
   goal. Reservations serve as admission estimates, so a provider can still
   report more usage after a call.
5. Verify the saved criteria before reporting `complete`. Include a short
   evidence summary. The ledger keeps the latest supplied progress, up to
   2,000 characters. On settlement, a token overrun takes precedence, then
   verified completion or failure, then an exhausted token or run budget.
   Cancellation closes the active occurrence with its reservation charged.
   Replayed, cancelled and interrupted settlements have no effect.

The ledger stores claims and stop reasons. A caller owns dispatch, cancellation
of in-flight work, evaluation of the completion criteria and reporting. The
ledger cannot retract an external call already dispatched. Goal and occurrence
records carry no expiry. Any future retention policy must preserve replay
protection for old requests.
