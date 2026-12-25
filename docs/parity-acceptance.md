# Record live parity acceptance

From a checkout with the release commit available, read the public health endpoint and the latest [Deploy run](https://github.com/hyperlapse122/think-agent/actions/workflows/deploy.yml?query=branch%3Amain). Pass the full production SHA and the run ID to the reader.

```sh
node scripts/parity-acceptance.mjs <release-sha> <deploy-run-id> > acceptance.json
```

The reader uses GET requests to GitHub and `https://think.h82.dev/healthz`. Set `GH_TOKEN` if GitHub rate limits anonymous requests. The reader sends that token only to GitHub. It exits 0 when every row passes, 2 when rows are blocked, and 1 for a failed row or invalid release evidence. It writes no report when it cannot validate the inputs. Re-run it when you need to verify a saved report against the current deployment.

The reader requires the required CI job, the real-model step, release publication, and the production step with its smoke check to pass in the same Deploy attempt. Use a checkout whose evidence producers and parity matrix match the deployed commit. The reader checks the deployment and CI workflows, release and smoke scripts, model fixtures and test configuration. An attempt that reran only some jobs can lack required evidence.

The reader checks main's Deploy history before and after collecting evidence. An active run, a newer failed run, or a changed attempt invalidates the report even when health still shows the same SHA. A rerun can update an older workflow entry. The reader stops if it cannot establish a complete run history.

The real-model step uses Anthropic with synthetic fixtures for Telegram, Second Brain, skills and delegation. Its job reference covers tool choice, memory recall, memory isolation, memory correction, skill use and delegation. The production smoke step checks the actual webhook registration and rejection, the primary model gateway, and primary search. The smoke step also checks live Second Brain reads when the binding is enabled. A passing production step alone does not identify the binding mode. These results cover parts of several parity rows. Each complete live row needs its own result.

The release-matched `Model settings smoke` verdict covers the deployed `/model` menu and next-turn selection against catalog metadata in isolated storage. It does not provide evidence of private Telegram delivery, generation with the selected model, or a live fallback retry.

## Record a row result

Use the procedures below to evaluate already authorized live evidence. Where a procedure needs a new production write, a chargeable call, real account data, or an unavailable integration, leave the row blocked under [#87](https://github.com/hyperlapse122/think-agent/issues/87). Use the listed offline suites in [the parity matrix](parity.md) to rehearse missing scenarios with fixtures. Run one suite per command, for example `pnpm --filter @h82/agent run test test/telegram-restarts.test.ts`.

For each completed live check, the repo owner posts a new comment on #87 with the JSON below, using the exact capability name from the procedure. Use `fail` for an observed failure. Use `pass` only when the whole procedure has live evidence. Omit incomplete rows. Use UTC and the time the observations were completed. The time must fall between the deployment step's completion and the comment's creation. Post a new comment for corrections. Use one current result per capability in a report.

```json
{
  "release": "<full-release-sha>",
  "run": "<deploy-run-id>",
  "attempt": 1,
  "observedAt": "2026-12-24T12:00:00Z",
  "results": [{"capability": "Private chat, queue and stop", "verdict": "pass"}]
}
```

The comment is the evidence reference for the operator's observation. Keep it to this JSON, optionally in a single JSON code block. Record no prompts, transcripts, account details, screenshots, provider responses, or log excerpts. Supply the numeric comment IDs after the run ID. For example, `node scripts/parity-acceptance.mjs <release-sha> <deploy-run-id> <comment-id>`. The reader verifies comment ownership, format, date, and deployment identity. The owner attests to the observed behavior.

## Live procedures

| Capability | Observe on the released Worker using synthetic test data |
| --- | --- |
| Private chat, queue and stop | Compare authorized and unauthorized Telegram delivery. Interrupt a queued turn and observe a restart while a turn is pending. Verify the stopped turn stays stopped and the remaining turn yields one private reply. Webhook registration and rejection are in the production smoke. |
| Reminders, recurring jobs and delivery | Use `/status jobs ID` to compare the recorded due time and Telegram acceptance time with the observed message for a one-shot reminder and two consecutive occurrences of a recurring job. Inspect delivery state after a retry and confirm one message per occurrence. |
| Action approval | Find `Approval smoke` with `checks.approvals: "ok"` in the Deploy log or summary. Match the release to health and the Deploy run. For interactive acceptance, observe a harmless action in the real owner queue, reject it, and verify zero effects. Approve a fresh action, verify one effect, then repeat the callback and try an expired callback. For #99, match the `MCP grant smoke` verdict and release to the Deploy run. Then use a harmless ask-mode tool on a connected MCP server with the real owner. Approve an exact call for reuse, repeat it without another prompt, revoke it through `/approvals revoke ID`, and repeat it again. Verify the last call asks for approval and produces no external effect before the owner approves. |
| Model fallback, usage and cost limits | Use permitted evidence of a primary provider outage or a controlled failure with an authorized isolated fixture. Confirm the configured alternate model answers. Use `/status` to match usage and configured pricing to the run, and confirm a budget denial prevents a model call. The deployment checks cover the primary path and the evaluation budget. |
| Diagnostics and behavior tests | Find `Diagnostics smoke` with `checks.diagnostics: "ok"` in the Deploy log or summary. Match its release to health and the Deploy run. The smoke uses the `/doctor` checks and `/status` release formatter. Confirm that `Check real model behavior` passed in the same Deploy attempt. |
| Delegated agents and sustained work | Follow a bounded live delegate from creation through a restart to completion. Verify tool scope, one completion in the originating conversation, and cancellation on `/stop`. Use the model trial for routing and child-result evidence with synthetic integrations. |
| Monitoring, calendars and event-driven work | Find `Event smoke` with `checks.events: "ok"` in the Deploy log or summary. Match its release to health and the Deploy run. For live verification, observe a monitor on a synthetic resource and a test calendar with a fixed due time. Check that one authorized event is delivered to the expected conversation and that replayed or unauthorized events produce no duplicate delivery. |
| Transcript search | Search two synthetic markers in a fixture conversation. Verify the expected marker and matching turn are returned, and that an absent marker has no match. |
| Separate conversations | Find `Conversations smoke` with `checks.conversations: "ok"` in the Deploy log or summary. Match its release to health and the Deploy run. The probe verifies selection, isolated SDK session history and search, delayed reply targets after switches, and suppression of late responses after reset and reopen. It verifies sibling response and completed delivery retry decisions with local callbacks. Live Telegram delivery is covered under Private chat, queue and stop. |
| Character, memory, skills and learning | Observe the expected character in a reply, a sanctioned skill load, and recall of a synthetic note from a live Second Brain fixture. Verify a correction replaces the old preference after restart and the same marker in another workspace is excluded. The model trials exercise those behaviors with synthetic integrations. |
| MCP servers and skill files | Use a dedicated test OAuth account to complete sign-in to an approved test server. Verify a permitted tool and a skill resource are available. Verify a tool outside the grant remains unavailable and authorization expiry requires reconnecting. |
| Voice, images and PDFs | Observe the owner Telegram path with a synthetic spoken phrase, an image with a printed marker, and a PDF with a different marker. Match the transcription and the media follow-up answers to the fixtures. If speech replies are enabled, check that the bot also returns playable speech. |
| Checkpoints | Compare a fixture conversation's file contents before and after a checkpoint restore. Verify restore returns the old contents. Restore the checkpoint named in `undoThisWith` and verify that it brings back the later contents. |
| Web research | The real-model step checks public fixture retrieval, exact citation and denial of a page-only URL. The production smoke step checks primary search connectivity. Observe the deployed owner's web research flow for the complete row. |
| Interactive browser | Compare an approved test origin with a separate fixture origin outside the approved domains. Verify Browser Run rejects navigation outside the grant, and verify approval expires at the end of its window. |
| Second client | Compare the terminal client and owner Telegram view of a synthetic turn in `main`. Verify the client receives the answer once, Telegram keeps its expected delivery behavior, and an unauthorized connection is rejected. |
