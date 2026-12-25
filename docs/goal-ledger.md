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
   can be reused. The Telegram owner commands key goals by conversation name
   and reset epoch, and remove the old generation's ledger atomically with
   respect to ledger readers before resetting or deleting the conversation.
   `create` fixes the objective, criteria and both budgets. Replaying the same
   definition is safe. A terminal goal stays in storage for that generation.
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

`GoalRuns` uses an SDK interval schedule after the owner confirms a start. A
wake is identified by its schedule and due time. The executor checks the saved
schedule and conversation generation, reserves one model attempt with the
existing run/day guard, and commits the claim before dispatch. The reservation
uses the UTF-8 bytes of the serialized prompt, a 512-token framing allowance,
and the model's output cap. The model is given only the goal fields and prior
progress. It must report evidence against the criteria for completion.

The executor stops an interrupted active claim and retains its reservation at
startup. It commits each terminal reason with one durable delivery in the same
transaction. Reset and deletion fence new calls, abort in-flight work locally,
remove ledger rows, and retire outstanding deliveries for that generation.
Requests already in flight may still reach their destination. Goal and
occurrence records carry no time-based expiry. See [Conversation goals](operations.md#conversation-goals)
for commands and limits.
