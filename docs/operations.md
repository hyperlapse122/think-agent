# Operations

Send these commands in the bot's private chat. They call no model. A deployment also adds them to Telegram's "/" menu.

| Command | Result |
| --- | --- |
| `/help` | Lists the commands |
| `/doctor` | Checks deployment bindings, secret availability, providers, and MCP connections |
| `/model` | Choose models for conversations, compaction, delegation, monitors, scheduled reports, and background skill review. Set fallback and effort or restore deployment defaults. |
| `/status` | Release, deliveries, approvals, monitors, recent runs, and today's model costs and cache hits |
| `/monitors` | Page monitor IDs. Add an ID to see recent checks. |
| `/status jobs ID` | Shows recent automatic occurrences, manual runs, and delivery evidence for one job |
| `/reminders [run ID\|budget ID [TOKENS\|clear]\|reschedule ID WHEN\|edit ID TEXT\|pause ID\|resume ID\|cancel ID]` | Lists reminders and scheduled reports, or acts on a job by ID |
| `/status delegates [ID]` | Shows tool history for delegated tasks in the open conversation |
| `/stop` | Stops the running answers and the delegated tasks of all conversations |
| `/stop delegate WORK TASK` | Stops one delegated task in the open conversation |
| `/delegate_files REQUEST` | Starts delegated work with specific workspace text files, runs selected checks or proposes edits |
| `/delegate_files revoke WORK` | Revokes this work’s workspace file selection and inherited selections |
| `/continue WORK TASK FOLLOW-UP` | Approves a follow-up to a completed delegated task in the open conversation |
| `/resume`, `/new`, `/reset`, `/export`, `/search` | See [Conversations](#conversations) |
| `/context` | Shows retained context usage for the open conversation |
| `/compact` | Summarizes older messages in the open conversation |
| `/tasks` | See [Task lists](#task-lists) |
| `/goal` | See [Conversation goals](#conversation-goals) |
| `/deliveries` | Lists failed and uncertain messages. Add `resend ID` or `dismiss ID` |
| `/approvals` | Lists open approvals. Add `approve ID` or `reject ID` |
| `/web_tools` | Shows or changes [web search and fetch settings](#web-search-and-fetch) |
| `/browser` | See [Browser sessions](#browser-sessions) |
| `/soul` | See [Character](#character) |
| `/skills`, `/learn`, `/mcp` | See [Extensions](extensions.md) |

## Diagnose the deployment

Send `/doctor` in the owner's private Telegram chat. The report shows which bindings and Worker secrets are configured and omits secret values and upstream error text.

The command checks the selected conversation model and each effective fallback in order. It uses provider metadata and makes no model generations. Owner choices in `/model` take precedence over the deployment defaults. An empty list or a list containing only the selected primary displays `Model fallback: disabled`.

| What you see | What it means and what to do |
| --- | --- |
| Binding or secret is `configured` | The Worker has a value. If a required binding or secret is `unavailable`, restore it in the deployment settings and redeploy. |
| Second Brain is `unavailable` | The Worker could not read the service catalog. Check the service binding and the Second Brain Worker. If memory is `disabled`, set `MEMORY_ENABLED=true` and redeploy to enable it. |
| A model is `reachable` | Its provider returned model metadata. The command stops at the catalog. Use the [deployment smoke check](#deployment-smoke-check) to verify that the deployment's primary model returns an answer and that Exa search works. |
| A model is `unavailable` | Check AI Gateway for Anthropic routes or the AI binding for Workers AI routes, then check the selected models in `/model`. |
| An MCP server is `reachable` | The last recorded connection was ready. `/doctor` reads this snapshot without contacting the server. If the server is `unavailable` or its state is `unknown`, use `/mcp reconnect NAME`. Use `/mcp enable NAME` for a disabled server. |
| A search or speech provider is `unknown` | `/doctor` cannot verify the provider key stored in AI Gateway. Check that key if the provider fails. |

If the bot does not answer, check that `TELEGRAM_WEBHOOK_SECRET` is set on the Worker and matches the secret used to register the webhook. The Worker rejects webhook requests when its secret is unset.

Application logs name the failed operation and omit exceptions, conversation names and upstream response bodies. `Browser Run failed` includes the HTTP status when the service rejects a request. A `429` means the agent tried a direct fetch after a rate limit. For `Second Brain's catalog failed`, check the binding with `/doctor`. Runtime and dependency logs are separate and may contain private details.

## Deployment smoke check

The production workflow verifies the Worker release SHA, the webhook's rejection of unauthenticated requests, and its registered URL in Telegram. It fails if updates are pending and Telegram recorded a delivery error in the past five minutes. It then reads one item through the configured Second Brain binding, requests a short response from the deployment's primary model through AI Gateway, and runs one Exa search. The probe returns only the release and dependency statuses. With `MEMORY_ENABLED=false`, it expects the memory binding to be absent.

To rerun the checks, provide the deployed `OWNER_CLIENT_SECRET` and `TELEGRAM_BOT_TOKEN` in the environment and run `infra/scripts/smoke.sh <https-worker-origin> <release-sha>`. Set `MEMORY_ENABLED=false` for a release with memory disabled and set `ASSISTANT_FALLBACK_MODEL` if the deployment configures a fallback. The dependency checks use the deployment's provider keys. The checkpoint, transcript search, diagnostics, named-conversation, action approval, saved MCP grant, and event admission probes record the verified release and verdict in the Deploy log and step summary. See [Deployment verification](platform.md#deployment-verification).

To inspect the recorded Deploy checks and match them to the current release without calling providers, use the [parity acceptance reader](parity-acceptance.md).

## One-time Workers AI fallback canary

**The single authorized dispatch returned HTTP 400. Treat it as consumed.** Do not retry, rearm the workflow, or clear the claim. The status alone does not identify the rejecting layer or establish whether the claim was written.

The workflow sends one authenticated POST to `https://think.h82.dev/owner/fallback-canary`, with the workflow commit as the required deployed SHA. It refuses redirects and has no dispatch inputs or automatic trigger. The route rejects query parameters and any body bytes before claiming. A POST can expose a stream even when curl sends zero bytes. The old guard returned 400 for that case in local workerd tests. The Worker now requires an absent body or verified end of stream within two seconds and 16 reads. It stops at the first byte and rejects unreadable or stalled streams.

The Worker writes one permanent claim to a dedicated SQLite Durable Object before any provider execution. It uses an isolated ledger and a fixed synthetic prompt to exercise the existing router, simulate a transient primary failure, and request a short response from the configured Workers AI fallback. A zero-budget control must reject before either model runs. The step summary reports the SHA, fallback model and token counts, configured cost, the values from the status formatter, and zero calls for the denial control. The prompt, response, credentials, and upstream errors stay out of the evidence. GLM-5.3 uses low reasoning effort with a 512-token completion cap because the model requires reasoning. [GLM-5.3 parameters](https://developers.cloudflare.com/workers-ai/models/glm-5.3/#parameters)

The workflow skips the gateway cache and sets one gateway attempt and zero AI SDK retries. [Cloudflare AI SDK gateway options](https://developers.cloudflare.com/agents/models/ai-sdk/#gateway-options) · [Cloudflare request handling](https://developers.cloudflare.com/ai-gateway/configuration/request-handling/#request-retries)

A stale SHA returns HTTP 412 before claiming. An existing claim returns HTTP 409, including across releases. If the request times out or reports an ambiguous failure, treat the invocation as consumed and stop. After recording the outcome in #201 and #197, track removal of the workflow and route as follow-up. Preserve the claim through cleanup and any rollback.

## Model settings

Send `/model` to see the current settings. Choose an Anthropic model, a Workers AI fallback or an effort level. The buttons show the effort levels the primary model supports. Changes apply to all conversations from the next turn and survive deployments.

If a setting changes while a menu is open, reopen `/model` to choose again. Changing the primary model clears the saved effort, so changing either one expires older buttons for both. Fallback choices remain independent. Any model setting change expires older **Restore deployment defaults** buttons. Restoring defaults expires all earlier choices.

If a saved model disappears or its provider cannot confirm availability, the agent alerts you and uses the deployment default. Your saved choice stays in place so it can work again when the provider recovers.

In `/model`, select **Choose compaction model** to pick an Anthropic or Workers AI model for summarizing older messages. **Follow the conversation model** clears the override and uses the conversation model and its effort. A dedicated model uses its own default effort and the same configured fallback for eligible transient failures. If the dedicated model becomes unavailable in the catalog, compaction uses the conversation model until the saved choice is available again. The menu shows both the saved choice and the temporary behavior.

In `/model`, select **Choose delegation model** to pick a model for new background research tasks across main and named conversations. The picker lists Anthropic models and Workers AI models that support tool calling. **Follow the conversation model** clears the override and uses the conversation model and its effort. A dedicated model uses its own default effort and the configured fallback when the normal retry and tool checks allow it. If the saved model is unavailable in the catalog, new tasks follow the conversation model. The menu keeps showing the saved choice and the temporary behavior.

Each task saves its resolved model, effort, and fallback before launch. Changes in `/model` apply to new batches. In-progress tasks keep the saved routing across restarts, and work queued before model snapshots existed uses the conversation model on first execution. The turn that combines results uses the conversation model. The child tasks share the originating run’s budget, and `/status` reports the actual models used for delegation.

To choose settings for one task, open `/model` → **Choose delegation model** in your private Telegram chat to see available models. Return to the chat and ask “Delegate the lookup using `MODEL_ID` at high effort. Use the usual settings for the summary.” Replace `MODEL_ID` with the provider’s model ID. The `/model` summary shows the ID for each saved model. The assistant sends `{task, model: "MODEL_ID", effort: "high"}` for the lookup. Choose a model that supports the requested level. Workers AI models use their own effort defaults.

Specify just `model` to use that model’s default effort. Specify just `effort` to use the usual delegation model at that effort. Omit both to use the usual model and effort. The existing fallback rules apply. A task with an unavailable model or unsupported effort fails before generation. Valid siblings continue. Use `/status delegates ID` for the task’s failure.

In `/model`, select **Choose monitor model** to pick a model with tool calling for monitor turns in any conversation. By default, monitors follow the conversation model and its effort. **Follow the conversation model** clears the override. **Restore deployment defaults** clears all model overrides. Open `/model` again if a menu expires or another change makes it stale.

Each monitor turn saves its model, effort, and fallback when it starts. The selection lasts through tool calls and recovery after a restart. A dedicated model uses its default effort and the configured fallback when the existing retry and tool checks allow it. If the catalog cannot verify the saved model, the menu shows the saved choice and new monitor turns use the conversation model. Pick another model or clear the override to restore the default behavior.

A monitor starts a turn only when the watched content changes. Monitor replies follow quiet hours, and the same run budgets and tool permissions apply. `/status` shows the actual models used for monitor turns.

In your private Telegram chat, use `/monitors` to list monitor IDs and `/monitors ID` to see up to 30 checks from the last seven days, newest first in UTC. You can ask the assistant to list watches if you need to match an ID to a page. History starts with newly observed checks and is deleted with the monitor. It stores no page text, URLs, instructions, or raw errors.

History shows when a baseline was saved, when content was unchanged or changed, and when a page could not be read. A changed check shows whether turn submission was confirmed. Telegram delivery is tracked separately, and a submitted turn can finish without a reply. History keeps the first observation for each scheduled occurrence. A retry can confirm submission for the same turn. If checks overlap, each compares what it read with the baseline available when it started. Expired rows are removed during setup, when a check is recorded, or when history is opened.

In `/model`, select **Choose scheduled report model** to pick a model with tool calling for reports in any conversation. By default, reports use the conversation model and its effort. Select **Follow the conversation model** to clear the override. Literal reminders send the saved text without calling a model.

### Review a recurring report suggestion

During a direct owner conversation, the assistant can suggest a daily, weekday, or weekly text report. The approval notice shows the exact request, the schedule in the configured owner time zone, the source conversation, the private Telegram destination, and the run limits.

Open the source conversation and choose **Approve once** or **Reject** in private Telegram. You can also send `/approvals approve ID` or `/approvals reject ID`. A proposal expires in 24 hours. Pending proposals create no job and start no report. You can also ask directly in your own words, such as “Schedule a report every weekday at 09:00.” Review the exact timing and request before confirming. If you provide the exact terms as JSON after a line containing `Schedule:`, those matching terms can be scheduled directly.

```text
Schedule:
{"mode":"report","when":"every weekday at 09:00","text":"Summarize the rail notes"}
```

Each approved job starts with tools disabled, no attached skill, and a cap of 32,000 tokens per run or the deployment's lower run cap. The existing report model, daily budget, quiet hours, and delivery controls apply. Find the job in `/reminders` to pause, edit, cancel, or run it. Resetting or deleting its source conversation closes pending proposals and removes jobs created from them.

### Choose a model for one report

Find the report ID in `/reminders` and use these commands in your private Telegram chat.

- `/reminders model ID` shows the model and where the setting comes from.
- `/reminders model ID choices` lists available model IDs with tool calling. Send `/reminders model ID set MODEL` with one of those IDs to save it.
- `/reminders model ID clear` returns the report to the global scheduled report setting in `/model`.

A report uses its own available override first, then the global scheduled report model, then the conversation model. A dedicated model uses its default effort. If the catalog cannot verify a saved model or it loses tool support, the setting stays saved and new runs use the next available default. Inspect the report to see the effective model. Choose another model or clear the override to recover immediately.

Manual runs save their resolved model, effort, and configured fallback at queue time. Automatic runs save them before submitting the report turn. A retry or restart reuses that route. Manual runs queued before this feature use the previous global routing rules when they first execute. The normal retry, token cap, tool restrictions, and permissions still apply. Editing, rescheduling, or pausing preserves the override. Cancelling removes the setting, and changing or resetting the global `/model` settings leaves per-report overrides in place.

### Pause or resume a recurring reminder or report

1. Send `/reminders` in your private Telegram chat to find the job ID and see whether the job is active or paused.
2. Send `/reminders pause ID` to skip future occurrences of a UTC cron or local wall-clock job.
3. Send `/reminders resume ID` to run it again at the next scheduled time. Occurrences due through the moment of resumption are skipped.

Pause and resume keep the job ID, history, report conversation, and attached skill revision. A callback is admitted when it reads the saved pause state immediately before recording the occurrence. A delivery or report admitted before a pause can still finish. Use `/reminders cancel ID` to remove a job, including one that is paused or scheduled to run once.

### Edit a reminder or report

In your private Telegram chat, send `/reminders` to find the job ID. Send `/reminders edit ID TEXT` with the full replacement text. For example, `/reminders edit abc123 Water the basil` replaces the text of reminder `abc123`.

You can edit one-shot jobs before they are due and recurring jobs while they are active or paused. The new text applies to occurrences due after the edit. Delayed occurrences keep the text that applied when they were due, and work already in progress keeps its original text.

The edit keeps the ID, timing, pause state, history, and destination. A report keeps the exact approved skill revision and uses the same permissions and approvals. Use 1 to 3500 characters. Text that fails a credential or instruction scan is rejected.

If you ask to schedule an edited one-shot or UTC cron job again with its original text, the agent shows the current text and how to edit it. If you ask to schedule it with the current text, the agent returns the existing job.

### Reschedule a reminder or report

Send `/reminders reschedule ID WHEN` in your private Telegram chat. Find the ID and current schedule with `/reminders`. Use the format for the job's existing schedule.

| Schedule | Example `WHEN` |
| --- | --- |
| Pending one-shot | `2027-01-09T09:00:00+09:00` |
| UTC cron | `0 8 * * 1` |
| Local wall-clock | `every weekday at 09:00` |

The job keeps its ID, text, history and pause state. Reports keep their conversation and approved skill revision. Local jobs use the configured owner time zone and follow its daylight saving transitions.

For a one-shot, send the command before the current due time. The new timing takes effect once the replacement is armed and saved. A delivery already queued or a report already submitted can finish. The change skips callbacks from the previous schedule that have yet to queue a delivery or submit a report. The replacement starts with occurrences due after the timing change. Rescheduling skips missed occurrences.

If the Worker stops before saving the change, the original schedule stays active. After the change is saved, only the replacement can dispatch. The Worker cleans up unused schedule entries on startup. If you miss the confirmation, check `/reminders` for the saved timing before retrying.

### Run a saved reminder or report now

In your private Telegram chat, send `/reminders run ID`. Find the job ID with `/reminders`. A manual run also works for a paused job. The job keeps its pause state and next automatic occurrence.

The request uses the text, report conversation, and skill revision saved when the command is accepted. An edit or cancellation after acceptance can still leave that manual run queued. The report needs its saved conversation when it starts. If the report uses a skill, the pinned revision must still be active. Manual reports follow the same model, budget, tool permissions, and approval rules as automatic reports. A literal reminder sends its text without generating a response.

Each new command message queues a separate run. Telegram redelivery of the same message cannot queue another one. If a command arrives out of order after a newer owner message, send a fresh command. Queued requests survive a Worker restart and expire if dispatch is more than 24 hours late.

Use `/status jobs ID` to check execution and delivery before sending another command. An uncertain Telegram delivery may have arrived. Use `/deliveries` to inspect, dismiss, or explicitly retry an uncertain or failed delivery.

### Cap tokens for a scheduled report

In your private Telegram chat, use `/reminders` to find the report ID. Send `/reminders budget ID` to view its cap, `/reminders budget ID 32000` to set it to 32,000 tokens per run, or `/reminders budget ID clear` to use the deployment limits alone. Use a positive whole number up to `RUN_TOKEN_BUDGET`. Literal reminders send text without a model call and have no token cap.

Each automatic occurrence takes its cap at first dispatch. Each manual run takes its cap when it is queued. Pausing, editing, and rescheduling keep the report's cap. A retry or approval continuation uses the original run's cap and spending. Setting or clearing a cap applies to future runs. If a report stops at its cap, adjust the cap or the report text and queue a new run with `/reminders run ID`.

The agent reserves an estimate of the prompt and the allowed output before each model attempt. It replaces that estimate with reported input and output usage, counting cached input at one tenth. Fallback attempts share the cap. The estimate stays charged when usage is unavailable, including after an interrupted attempt. A call already admitted can exceed its estimate because exact usage arrives from the provider after generation. The agent records the overage and stops further model calls for that run. The deployment's run, daily, and model limits also apply.

### Restrict tools for a scheduled report

Find the report ID in `/reminders`, then send a command in your private Telegram chat.

| Command | Effect |
| --- | --- |
| `/reminders tools ID` | Show the saved tool list or the default setting. |
| `/reminders tools ID set web_search web_fetch` | Replace the list with these exact tool names. Separate names with spaces. |
| `/reminders tools ID none` | Run the report with no tools. |
| `/reminders tools ID clear` | Use the default tools for new runs. |

A report can use a selected tool only when its model, current grants, report settings, and skill permissions allow the call. Literal reminders send their saved text. The tool list applies to reports only.

A scheduled run takes its list on its first dispatch attempt. A manual run takes its list when queued. If you restrict the list again, the change can remove tools from those runs, including retries and approval continuations. Clearing the list or adding tools restores access for new runs. Queue a new run with `/reminders run ID` to use the new settings immediately.

For nested calls, include both the entry point and the tool it calls. For example, use `set codemode web_search` to allow a script to search the web. Delegated tasks must also pass their own tool checks. For MCP, include `mcp` for discovery and trusted calls or `mcp_ask` for calls that require approval. Include each target as `mcp:SERVER:TOOL`, using the names shown by `/mcp tools SERVER`. To read an approved MCP skill, include `mcp` and `mcp_skill:SERVER`. Approval and grant requirements still apply.

### Check reminder and report history

In your private Telegram chat, send `/status jobs ID` with the ID returned when you scheduled the reminder or report. Use `/reminders` to find the ID of an active or paused job. You can inspect the same job from any conversation.

The reply shows up to ten automatic occurrences, latest due first, for one-shot reminders, UTC cron jobs, and local wall-clock jobs. Each occurrence shows its due time in UTC, with local time and zone when recorded. **Manual runs** shows up to ten requests with their request times. Execution shows the callback or report run state and the report's chat when recorded. Delivery shows the last recorded state of the reminder or report output and when it changed. **Accepted by Telegram** means Telegram acknowledged every part. A queued or completed report can still have unknown delivery. Error alerts and approval messages are separate from report output.

Callback and run evidence is available for occurrences due and manual runs requested in the last 30 days, including after cancellation or a Worker restart. The delivery queue keeps sent and dismissed records for seven days and failed or uncertain records for 30 days. An occurrence can appear with unknown delivery after its delivery record expires. Older jobs with retained run or delivery records can show partial history. The scheduler skips callbacks more than 24 hours late and does not backfill occurrences it never invokes.

This command reads the scheduler and saved evidence without rerunning the job or retrying delivery. The reply omits reminder text, report output, and failure details.

Each report occurrence saves its model, effort, and fallback when it starts. Tool calls and restarts keep that selection. A dedicated model uses its default effort and the configured fallback when the normal retry and tool checks allow it. Reports already queued before the upgrade use the conversation model. Future occurrences follow the current setting.

If the catalog cannot verify the saved choice, new reports use the conversation model and `/model` marks the saved choice as unavailable. Open `/model` again after a stale menu or catalog failure. Choose an available model or clear the override to recover. `/status` shows the models used under `schedule`.

In `/model`, select **Choose skill review model**, then choose an Anthropic or Workers AI text model. The reviewer accepts models without tool calling. **Follow the conversation model** clears the override. **Turn skill review off** pauses new reviews. **Restore deployment defaults** clears both the model choice and the off setting. The choice applies to new reviews across conversations and survives restarts.

If the saved model is unavailable, new reviews pause. Open `/model` again to choose an available model, follow the conversation model, or turn skill review off. `/status` shows the saved setting and usage under `skill review`. Review still requires a positive deployment token budget. See [background review and approval](extensions.md#review-skill-changes-in-telegram).

To attach a skill, ask in the conversation where the report should run. For example, “Every weekday at 08:00, run a depot inspection report using my approved `depot-inspection` skill.” This works for one-off and recurring reports. “List my scheduled reports” shows each attached skill’s name and revision alongside the schedule. Use `/skills usage` to find active local revisions.

Each run uses the exact approved revision selected when you scheduled it. It can read that revision’s reference files as needed and uses the usual report permissions, approvals and budgets. If the revision has been replaced, archived, removed or fails a safety check, the agent skips the report and tells you which schedule needs attention. Cancel the old schedule if it is still listed, then ask for a new one with an active revision. If you restore a skill from `/skills archived`, attach the new revision when rescheduling.

Compaction in an active turn uses the settings captured at the start of that turn. Compaction outside a turn uses the current settings. The choice applies to main and named conversations. The menu checks model catalogs without generating text. Compaction usage appears under the model that ran in `/status` and shares the existing budgets.

Restore the defaults to use the deployment model, effort, and fallback settings again. Add the model ID to `MODEL_PRICES` to price future calls. Token budgets still apply.

Set `ASSISTANT_FALLBACK_ROUTES` as a repository variable or in `infra/.env` to configure an ordered deployment default. The following example uses placeholder IDs.

```json
[
  { "provider": "workers-ai", "id": "@cf/example/text-model", "tools": false },
  { "provider": "anthropic", "id": "claude-example", "tools": true }
]
```

Use a Workers AI `@cf/author/model` ID or an Anthropic `claude-…` ID available through the existing gateway. Deployment validates the ID format and requires a `MODEL_PRICES` entry for every route. Set `tools` to true only after confirming the model supports function calls. The configuration check makes no provider requests. When a model appears twice, its first entry wins. If a route matches the selected primary, it is skipped.

`[]` turns off the deployment fallback. Leave the variable unset or blank to use the legacy `ASSISTANT_FALLBACK_MODEL` and `ASSISTANT_FALLBACK_TOOLS`. Choosing a specific Workers AI fallback in `/model` replaces the list with that model. Choosing **Turn fallback off** disables it. A saved pick that the catalog can no longer verify falls back to the deployment default and shows a warning.

Conversation, delegation, compaction, monitor, and scheduled report selections use the same fallback policy. Saved snapshots retain their route order or legacy single fallback. Removing a price skips that ordered route when an older snapshot runs. The deployment diagnostics and live fallback canary continue to cover the legacy Workers AI setting.

The agent advances on retryable provider failures before output starts. Routes with `tools: false` are skipped for requests that include tools or tool history. Ordered routes handle text and function tools. Requests with files or provider-executed tools stay on the primary. An Anthropic fallback uses its own default effort. Each attempt must pass the run and daily token budgets, and reported usage is attributed to the provider model that returned it. A failed attempt may have incurred charges even when the provider did not return usage.

## Conversations

The agent starts in the conversation `main`. Each conversation has its own messages, summary and search. All of them share the files, notes, skills, reminders, monitors and budgets.

| Command | Result |
| --- | --- |
| `/resume` | Lists the conversations and when you last used each |
| `/new [NAME]` | Starts a new conversation. Use `/resume NAME` to reopen one. A name is one word |
| `/reset [NAME]` | Asks you to confirm deletion of the messages, task list, and saved goals. Also drops unfinished work |
| `/export [NAME]` | Sends the messages as a Markdown file |
| `/search TEXT` | Finds saved text across conversations |
| `/tasks` | Shows progress on the open conversation's task list |

`/reset` and `/export` let you choose a conversation when you leave out the name. The open one is marked. The reset button works once, for 10 minutes, and only on the newest warning. `/reset NAME confirm` resets without a button.

An unnamed conversation gets a title from its first message. Use `/resume` to switch without typing a name. At 50 conversations, reuse one with `/reset`. Menus and input prompts expire after ten minutes. Send `/cancel` to dismiss a prompt.

A scheduled report, a monitor or a delegated task answers in the conversation that you asked in. When another one is open, the message starts with the name in brackets.

Set `CONVERSATION_RETENTION_DAYS` to delete named conversations that nobody used for so many days. The agent tells you which ones it deleted. It keeps `main`, the open conversation, and one with unfinished work.

A restart can interrupt an answer in a named conversation after its first words arrived. Telegram then shows an apology, and the full answer is only in the conversation. Ask for it again, or use `/export`.

### Search saved messages

Type `/search TEXT` in the owner's private Telegram chat. It matches part of a word and ignores case, so `/search 배포` can find `배포를`. Use `/search --in NAME TEXT` to search one conversation without opening it.

Results show up to eight matches, newest first, with the conversation, speaker, and UTC time. Send a result's `/search_view` command to see the match and up to two nearby messages on either side. The reply gives you commands for older and newer pages and for returning to the match. The latest search lasts ten minutes and survives a restart. Resetting or deleting a conversation makes its results unavailable.

The default search covers `main` and up to 11 recently used named conversations with stored history. It checks up to 200 recent records per conversation and skips stored messages over 64 KiB. Navigation reaches up to nine pages in either direction and checks up to 40 nearby records per direction. Partial replies show how many conversations were searched.

Search includes original messages retained through compaction. It reads saved text without starting a model turn or changing the open conversation. Tool parts, reasoning, system messages, and background prompts are excluded. The credential scan omits matching messages that contain detected credentials and hides their text in nearby messages.

### Context usage

Send `/context` in your private Telegram chat. To check another conversation, switch with `/resume NAME` first.

- **Retained history estimate** counts the active branch in estimated tokens, including summaries that replace compacted messages. It uses the same estimate as automatic compaction. The estimate excludes the system prompt, tool definitions, and context added at request time. While a reply runs, the estimate covers saved history.
- **Automatic compaction threshold** is 60,000 estimated history tokens. The report gives no model capacity or remaining context window.
- **Last reported model input** is the provider's input token count for the most recent conversation model call that reported it. It can include prompt and tool overhead. It can predate a compaction, and it survives a restart. It is unknown until a call reports input under this release and becomes unknown again after a reset.

The command reads the session without starting generation or compaction. Empty history shows 0 tokens. If an uncached history exceeds the read limit, its estimate is unknown. The reply contains counts and status only.

### Compact the open conversation

Type `/compact` in your private Telegram chat. To compact another conversation, first open it with `/resume NAME`. Compaction uses the model and fallback configured under `/model` and counts toward the usual token budgets. It can run below the automatic threshold. The SDK keeps the first messages and a recent tail, so empty or short conversations may have nothing to summarize.

Wait for running or queued replies and pending turn approvals to finish before compacting. A switch, reset, or new reply during summarization can cause the summary to be discarded. A model attempt already made can still count toward usage. If the agent restarts before answering, use `/context` to check retained history. The same Telegram message is never used to start another attempt.

A successful reply gives the estimated history tokens before and after compaction. Estimates exclude system prompts and tool definitions. The summary is used for future model context. Original messages remain available for search and export, and each conversation keeps its task list and files.

### Task lists

Ask the agent to keep a checklist or task list for multi-step work. In Korean, use `작업 목록` or `체크리스트`. The agent can update an open list when you ask it to continue. Use `/tasks` at any time to see which items are pending, in progress, or done.

## Conversation goals

Type these commands in the private owner chat. They use the currently open conversation.

| Command | Result |
| --- | --- |
| `/goal` | Shows command syntax |
| `/goal create 3 12000 \| Draft an inventory checklist \| Include a recount step` | Saves a goal with a cap of 3 runs and 12,000 tokens, and returns its ID |
| `/goal start ID` | Shows the limits before starting. Send `/goal start ID confirm` to start |
| `/goal list` | Lists saved goals, newest first |
| `/goal status ID` | Shows the objective, completion criteria, status, budget usage, and latest progress |
| `/goal cancel ID` | Shows the confirmation command. Send `/goal cancel ID confirm` to cancel |

Use whole numbers from 1 to 20 for the run cap and 1 to 1,000,000 for the token cap. Write the objective and completion criteria on one line each with 1 to 500 characters per field. Use `|` only to separate the fields. Each conversation can hold 20 goals, including cancelled goals.

A saved goal stays pending until you confirm the start. Goal runs can draft and reason from the objective, completion criteria, and latest progress. They have no tools or access to the conversation transcript, files, memory, or the web. Write criteria the model can check against its own text. For example, `/goal create 3 12000 | Draft an inventory checklist | Include a recount step`.

The agent uses the deployment primary model, with at most one request per run and up to 384 output tokens per request. Before calling, it reserves the estimated input and maximum output from the remaining goal budget. The deployment's run and daily limits apply too. The safest way to allow several runs is to leave room for the next reservation. Cached input counts in full. Missing usage keeps the reservation, and reported usage above the remaining budget stops the goal. Providers can report more input tokens than the preflight estimate.

The bot posts the stop reason in the private owner chat with the originating conversation name. Use `/goal status ID` there to read the latest work and completion evidence. Possible reasons include completion, run or token cap, deployment cap, cancellation, failure, and interruption. A restart between runs keeps the progress. A restart during a claimed run keeps its charge and stops the goal. Telegram sends with an unknown result appear in `/deliveries` for manual handling.

The bot rejects forwarded, replayed, out-of-order, and over-ten-minute-old goal commands. If a command reply goes missing, check `/goal list` or `/goal status ID` in that conversation. Reset or retention deletion removes its goals and retires unsent notifications. A request already sent to a provider or Telegram cannot be recalled.

Each conversation has one list, with up to 12 items of 160 characters each. Finished items stay visible until you ask the agent to replace or clear the list. The list survives restarts and conversation summaries. A reset or retention deletion clears it.

Only owner-started turns can read or update a list through the assistant. The list tracks progress during those turns. It does not start or schedule work on its own.

### Delegated tool history

Use `/status delegates` to see recent delegated tasks in the open conversation. Add the work ID to inspect a specific group of tasks. The assistant can read the same history through `delegate` status.

To stop one running task, copy its work ID and task number from that report into `/stop delegate WORK TASK` in your private Telegram chat. For example, a report line that reads `Work 93e2a7c1, task 2 (running)` takes `/stop delegate 93e2a7c1 2`. Task numbers stay the same when tasks finish or the agent restarts. The remaining tasks still produce one combined answer. If every task is cancelled, no combined answer is sent.

### Delegate workspace files

In your private Telegram chat, use `/delegate_files` to give a delegate specific workspace files. Send the command and its request together:

```text
/delegate_files {"goal":"Summarize meeting notes","tasks":[{"task":"List decisions","workspaceFiles":["/workspace/meeting.md"]}]}
```

Each task can select up to four regular UTF-8 `.md` or `.txt` files, up to 8 KiB each. A file task gets only `workspace_read` by default. Set `"tools":[]` for a task with no tools. Use `/status delegates` for results and evidence, `/continue WORK TASK FOLLOW-UP` to continue a completed task, and `/delegate_files revoke WORK` to revoke the selection for that work and its follow-ups. Changed or removed files require a new selection.

To request an edit, add `editFile` to the task in the same private Telegram command. It must name one of that task's selected files.

```text
/delegate_files {"goal":"Update meeting notes","tasks":[{"task":"Correct the date to January 12","workspaceFiles":["/workspace/meeting.md"],"editFile":"/workspace/meeting.md"}]}
```

Each edit task proposes one complete replacement of up to 8 KiB. Keep `workspace_read` enabled and omit `resultSchema` for edit tasks. Choose an existing, writable file. Hidden paths, credential paths, symlinks, hard links, agent instruction files (`AGENTS.md`, `SKILL.md`, `SOUL.md`), unsafe text and unchanged drafts are refused. Start a new command to revise a draft.

Think sends the exact current and proposed text to the owner as quoted JSON. Within each section, concatenate the decoded strings in order to recover the file exactly, including whitespace. In the originating conversation, choose **Approve once** or **Reject** within 24 hours. To decide using text, copy the `/approvals` command from the review. Use `/deliveries` to recover an unsuccessful or uncertain review delivery. `/stop delegate WORK TASK`, revoking the file selection, or resetting the conversation invalidates a pending edit.

When two drafts target the same revision, the first approved edit to commit changes the file. Later approvals for that revision report a stale edit. If the source changed, start a new command and review the new draft. A workspace write failure preserves the original file. The agent reports the changed path and task after a successful commit. Restart and callback retries reuse the recorded outcome. Use `/deliveries` to reconcile an uncertain Telegram delivery.

### Run an isolated file check

In a direct private Telegram message, add `check` to a task with `workspaceFiles`.

```text
/delegate_files {"goal":"Validate exported data","tasks":[{"task":"Check JSON syntax","workspaceFiles":["/workspace/export.txt"],"check":"json"}]}
```

Use `json` for JSON syntax, `nonempty` for content beyond whitespace, or `final-newline` for a trailing line feed. Every selected file must pass. Omit `tools`, `skill`, `editFile` and `resultSchema` on check tasks.

The delegate can run the owner's check once. The runtime receives temporary copies of that task's exact file revisions and returns only the status. The delegate cannot supply JavaScript or see the file contents. The check has no access to the source workspace, network, credentials, Git, or other tools.

Use `/status delegates WORK` for the recorded outcome and tool history. A changed revision, cancellation, revocation or conversation reset invalidates the check. An interrupted or unavailable check requires a new `/delegate_files` command. Telegram retries and `/continue` cannot run a check again.

### Continue a completed delegated task

1. Open the conversation that started the task. Send `/status delegates` and copy the work ID and task number of a completed task. Add a work ID to the status command to look up a task up to 30 days old.
2. In your private Telegram chat, type `/continue WORK TASK FOLLOW-UP`. Replace `WORK` and `TASK` with those values and write up to 4,000 characters of follow-up instructions. Sending the command approves the follow-up.
3. Use the new work ID in the reply to check progress with `/status delegates WORK` or stop it with `/stop delegate WORK 1`. To continue again, use the new work ID after its task completes. Each completed task accepts one continuation.

The child receives the original goal, the earlier task instructions, and the previous result as untrusted context. It keeps the saved model, effort, fallback, and result contract. The original tool list, URL grants, and approved skill revision limit the follow-up. The agent checks current access and availability before use. Older tasks without saved model and tool settings must start fresh. The follow-up has its own run budget and counts toward the daily budget. Its usage and tool history appear separately.

### Configure a delegated task

For a task that needs a validated JSON reply, the assistant can pass a `{task, resultSchema}` entry to `delegate` start. `resultSchema` is a JSON string, such as `{"type":"object","properties":{"code":{"type":"string"}},"required":["code"],"additionalProperties":false}`. Plain task strings still return text and can share a batch with structured tasks.

In your private Telegram chat, ask the assistant to restrict each background task to the tools you name. For example, ask “Delegate the lookup for this URL using only `web_fetch`, and delegate the summary without tools.” The assistant sends a `{task, tools: ["web_fetch"]}` entry and a separate `{task, tools: []}` entry. Omit `tools` to use the usual read-only tools. A task can combine `tools` with `resultSchema` or `skill`.

Use exact tool names, such as `web_search`, `web_fetch`, or `second_brain__recall` when available. `skill_reference` requires an approved skill attached to that task. If you omit `skill_reference` from an explicit list, the attachment supplies its procedure only. Unknown or unavailable tools reject the start request. URL grants still apply to `web_fetch`. Each task keeps its own tool list across restarts, and the history records only tools that ran.

The contract uses a subset of JSON Schema draft 7. Every schema node declares one type from `object`, `array`, `string`, `number`, `integer`, `boolean` or `null`. Supported keywords include `title`, `description`, scalar `const` and `enum`, and these type-specific constraints.

| Type              | Constraints                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------ |
| Object            | `properties`, `required`, boolean `additionalProperties`, `minProperties`, `maxProperties` |
| Array             | Single schema in `items`, `minItems`, `maxItems`                                           |
| String            | `minLength`, `maxLength`                                                                   |
| Number or integer | `minimum`, `maximum`                                                                       |

The schema may use up to 4,096 UTF-8 bytes and the reply up to 20,000. Both are limited to 16 levels of nesting and 2,000 JSON values. References, regular expressions, combinators and other keywords are rejected. Credential scans apply to the encoded and decoded data. A malformed, unsupported or unsafe schema rejects the batch before any task starts.

Numbers in contracts and replies must survive parsing and serialization with the same decimal value. Equivalent decimal and exponent spellings are accepted. Integers must be between −9,007,199,254,740,991 and 9,007,199,254,740,991 inclusive. For larger exact values, use a string in the schema and reply.

The parent stores the contract before launch and validates the child's JSON against that same contract after completion, including after a restart. Malformed, truncated, oversized, unsafe or mismatched JSON produces a generic task failure in the combining turn, with the child's tool history still available. Valid siblings are delivered in the same reply. Structured replies use the task's model, tool permissions and run budget.

Each task shows up to 32 actual tool executions in start order. An execution can succeed, fail, or end without a recorded outcome. The report distinguishes tasks that ran no tools from tasks with unavailable history and shows when the limit was reached. History becomes visible when the task ends. A task from before this feature can have unavailable history.

The record contains tool names and outcomes. It excludes tool inputs, outputs, error details, and file changes. Delegates remain read-only. File mutation evidence is tracked separately in [#84](https://github.com/hyperlapse122/think-agent/issues/84).

### Attach a skill to a delegated task

In a conversation you start, ask the assistant to use an approved local skill for a specific background task. For example, ask “Use the packing-check skill for the parcel lookup and return the code as JSON.” To choose the exact revision yourself, include its ID from `/skills usage`. The assistant sends `{task, skill: {name, revision}}` to `delegate` and can add `resultSchema` to the same entry.

The child gets that revision's procedure and can open its listed references on demand. A local skill can have up to four reference files of up to 4,000 characters each. The skill grants no URLs or tool permissions. The task keeps the model and budget assigned to the batch and adds one use in `/skills usage` when its first model request is admitted.

Editing, undoing or archiving the skill invalidates a running task's binding. Restoring it creates a fresh revision. An unavailable, unsafe or unapproved revision fails that task while valid siblings continue. Check `/status delegates ID` for the failure and any recorded tool executions, then start a new task with the current approved revision. Use `/stop` to cancel work.

## Character

`SOUL.md` says who the agent is: its character, tone and principles. All conversations share it. To change it, tell the agent how it should be, for example "Be more direct". The agent rewrites the file and tells you so in a separate message. Only an answer to your own message can do that, never a monitor, an event or a scheduled run.

| Command | Result |
| --- | --- |
| `/soul` | Shows the file |
| `/soul undo` | Brings back the text before the last change. Repeat it to go further back. The undone text stays under `history/` |

You can also edit the file yourself. It is `SOUL.md` in the R2 bucket `think-agent-soul`, or `WORKER_NAME` with `-soul`. The next message uses it. Until the first change the bucket is empty, and a default applies. An upload from outside the agent starts a new history, so `/soul undo` can't go back past it. The replaced texts stay under `history/`.

Facts about you belong in Second Brain, not in this file.

## Web search and fetch

Type `/web_tools` in the owner's private Telegram chat to see the setting for each context. Use `/web_tools disable CONTEXT` to turn off both `web_search` and `web_fetch`, and `/web_tools restore CONTEXT` to return to the normal tool policy.

| Context | Where it applies |
| --- | --- |
| `chat` | Main and named conversations, including the owner client and replies that combine delegated results |
| `report` | Scheduled reports, reports started with `/reminders run`, and their approval continuations |
| `delegate` | Delegated tasks, including follow-ups, regardless of what started them |

The settings are independent and survive restarts and conversation resets. All three start at `default`, which follows the normal tool rules. Restoration still requires an exact URL grant for fetches and respects the task's approved tool scope. A follow-up keeps the original delegated task's scope.

New turns list the tools permitted at their start. An active turn can still show a tool it was offered earlier, but any new call is checked against the current setting before web work begins. Calls that already started can finish. Code Mode checks the setting when it builds a script's tool catalog and again when the script calls a web tool.

These settings apply to the two built-in tools. Browser sessions, MCP tools, skill imports, event and monitor runs, and deployment probes use their existing controls.

## Browser sessions

The agent opens a browser only after you approve a session. The request names the purpose and the domains. An approval covers every click and form on those domains for 30 minutes, in the conversation that asked. Browser Run blocks all other hosts.

Answers to your messages can use the session. If a monitor, event or scheduled run asks to open a browser, your approval lets that run use it until it finishes or pauses for another approval. It still cannot change `SOUL.md`. Approving a different action does not renew browser access.

Older approvals may lack a reliable record of who started the run. The approved action still runs. Send a new message if you want the agent to change `SOUL.md` or use an existing session.

`/browser` gives you links to the open pages. Use one to type a password or a code yourself, so that it stays out of the chat. The agent can still read an open page with its fields and cookies, so approve only domains where you accept that. Open a link within 5 minutes, and don't share it, because it controls the page. `/browser close`, `/stop` and `/reset` end the session, and an idle browser closes after 10 minutes.

## Terminal client

`scripts/chat.mjs` shows the `main` conversation as it happens, also what you send in Telegram, and lets you write and stop. It needs Node.js 26 and no installation.

1. Set `OWNER_CLIENT_SECRET` to a long random string and deploy.
2. Run the client:

   ```sh
   OWNER_CLIENT_ORIGIN=https://your-worker.example OWNER_CLIENT_SECRET=... node scripts/chat.mjs
   ```

`/stop` stops the running answer, and `/quit` leaves. Answers to the client stay out of Telegram. Approvals go only to Telegram, and so does the answer after one. The secret lets its holder read, continue, stop and clear `main`, but not approve an action. To shut out a client, change the secret and deploy. That also closes the open connections.

## Calendars and mail

For a calendar, give the agent its secret iCalendar address and say what to watch for, or ask for a daily report about it. For mail, let your mail service or a script forward what matters to the [event webhook](../README.md#owner-event-webhook), or connect an MCP server for it. The agent has no mailbox of its own.

## When something fails

| What you see | What to do |
|---|---|
| A run has the status `budget` | It reached its report token cap, `RUN_TOKEN_BUDGET`, or `DAILY_TOKEN_BUDGET`. The day resets at midnight in `OWNER_TIME_ZONE`. |
| A run has the status `error` | `/status` shows the provider's reason. Check the AI Gateway's keys and the model name. |
| A delivery is `uncertain` | A restart interrupted the send. Look in the chat, then resend or dismiss it. |
| A delivery is `failed` | Telegram refused it. Resend it when the cause is gone. |
| "I can't reach my memory" | Second Brain doesn't answer. The agent refuses to answer without it. Check that Worker. |
| The agent doesn't know a note that you expect | The search before the answer may have failed or passed 1.5 seconds. The Worker's log then says "The prompt got no recall". Ask the agent to search its memory. |
| An answer stops after a restart | Think says so in the chat. Send the message again. |
| A bad release | Revert its pull request. Don't destroy Terraform resources, and don't rename the Worker: that loses the Durable Object. |

## Run and tool counts in `/status`

In main and named conversations, Think calls `beforeTurn` to open the run and check its budget before the turn's inference. Transcript compaction can run earlier under its own metering. For a server tool offered to the model, `beforeToolCall` checks current restrictions before the tool body runs. Scheduled reports check their saved tool scope and current restrictions again at execution, including when a decision resumes work after a restart. [Think lifecycle hooks](https://developers.cloudflare.com/agents/harnesses/think/lifecycle-hooks/)

`afterToolCall` adds the tool name and count to the row for the hook's request ID. The count describes outcomes delivered by Think, including a blocked, substituted, or failed call if Think reports its outcome. It can also include the request that opened an approval. Approval decisions and dispatch have their own records. Follow-up model tools count on the continuation's row, which retains the original occurrence for scheduled report budgets. Tool-count telemetry stores names and counts only. Nested Codemode calls and direct approval dispatch have their own paths outside this counter.

`onChatResponse` records completion, cancellation, or an error while preserving a budget stop. Completion describes the Think turn and can include one that paused for an owner decision. Clearing a conversation settles its active ledger row even when Think skips the response hook. A restart can leave an active row running until Think recovers and settles it. The counts are diagnostic and depend on the SDK delivering its outcome hooks.

Delegates have their own tool checks, and their run rows share the parent budget. The parent counts the call to `delegate`. The child reports its status and separate tool evidence through `/status delegates`. Local delegated file-edit approval turns use the existing approval and edit receipts. Offline Worker tests exercise the real Think turns with fake model and service responses, including stale tool permissions, a delegate, and approval recovery.

## Model usage in `/status`

Today's breakdown groups usage by model and purpose across runs started since midnight in `OWNER_TIME_ZONE`. A run that continues past midnight keeps its original day for both budget and reporting. A turn's purpose comes from its origin, such as chat, schedule, or delegate. Compaction and capability checks have their own purpose even when they share a turn's budget. A turn that uses both the primary and fallback shows usage under both models.

Cache hit rate is total cache-read tokens divided by total input tokens in each group. If the model reports no input tokens, the group shows “no input tokens.” The report counts settled calls that returned usage, so failed or interrupted calls without usage may be absent. Prices come from `MODEL_PRICES` when usage is recorded. A missing price appears as unknown, and later changes to prices don't recalculate older costs. Budgets still count tokens, with cached input counting as a tenth.

Usage recorded before this breakdown stays in today's total and in the recent run summaries without model or purpose attribution. Usage details expire with their runs under the same 30-day retention policy. Telegram delivers long status reports as a file.
