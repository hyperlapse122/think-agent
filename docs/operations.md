# Operations

Send these commands in the bot's private chat. They call no model. A deployment also adds them to Telegram's "/" menu.

| Command | Result |
| --- | --- |
| `/help` | Lists the commands |
| `/status` | Release, waiting and failed deliveries, open approvals, monitors, and recent runs with their tokens, cost, tools and failure |
| `/stop` | Stops the running answers and the delegated tasks of all conversations |
| `/chats`, `/chat`, `/reset`, `/export` | See [Conversations](#conversations) |
| `/deliveries` | Lists failed and uncertain messages. Add `resend ID` or `dismiss ID` |
| `/approvals` | Lists open approvals. Add `approve ID` or `reject ID` |
| `/browser` | See [Browser sessions](#browser-sessions) |
| `/skills`, `/mcp` | See [Extensions](extensions.md) |

## Conversations

The agent starts in the conversation `main`. Each conversation has its own messages, summary and search. All of them share the files, notes, skills, reminders, monitors and budgets.

| Command | Result |
| --- | --- |
| `/chats` | Lists the conversations and when you last used each |
| `/chat NAME` | Opens a conversation, or starts it. A name is one word |
| `/reset [NAME]` | Says what a reset deletes. Add `confirm` to delete the messages and drop unfinished work |
| `/export [NAME]` | Sends the messages as a Markdown file |

`/reset` and `/export` work on the open conversation when you leave out the name. To confirm a reset, always give the name.

A scheduled report, a monitor or a delegated task answers in the conversation that you asked in. When another one is open, the message starts with the name in brackets.

Set `CONVERSATION_RETENTION_DAYS` to delete named conversations that nobody used for so many days. The agent tells you which ones it deleted. It keeps `main`, the open conversation, and one with unfinished work.

A restart can interrupt an answer in a named conversation after its first words arrived. Telegram then shows an apology, and the full answer is only in the conversation. Ask for it again, or use `/export`.

## Browser sessions

The agent opens a browser only after you approve a session. The request names the purpose and the domains. An approval covers every click and form on those domains for 30 minutes, in the conversation that asked. Only answers to your own messages can use it, never a monitor, an event or a scheduled run. Browser Run blocks all other hosts.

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
| A run has the status `budget` | It reached `RUN_TOKEN_BUDGET` or `DAILY_TOKEN_BUDGET`. The day resets at midnight in `OWNER_TIME_ZONE`. |
| A run has the status `error` | `/status` shows the provider's reason. Check the AI Gateway's keys and the model name. |
| A delivery is `uncertain` | A restart interrupted the send. Look in the chat, then resend or dismiss it. |
| A delivery is `failed` | Telegram refused it. Resend it when the cause is gone. |
| "I can't reach my memory" | Second Brain doesn't answer. The agent refuses to answer without it. Check that Worker. |
| An answer stops after a restart | Think says so in the chat. Send the message again. |
| A bad release | Revert its pull request. Don't destroy Terraform resources, and don't rename the Worker: that loses the Durable Object. |

A cost shows as unknown until `MODEL_PRICES` lists the model. Budgets count tokens, with cached input as a tenth, so they work without prices.

## Back up and restore

Set `OWNER_BACKUP_SECRET` to a long random string and deploy. For GitHub Actions, add it as a repository secret. Without it, the endpoint returns 404.

```sh
curl -fsS "$ORIGIN/owner/backup" -H "Authorization: Bearer $OWNER_BACKUP_SECRET" -o backup.ndjson
```

The archive holds every conversation with all branches, the workspace with its Git history, skills, reminders, monitors, MCP permissions, deliveries, the run records and the settings' names of models and zones. It holds no deployment secret and no MCP credential. It does hold everything you and the agent wrote, so store it like the conversation itself.

It leaves out:

- Second Brain, which has its own export.
- Running turns and delegated agents. A restored delegation is cancelled.
- The paused action behind an open approval. A restored approval is expired, so ask for the action again.

Rehearse a restore without touching the live agent:

```sh
curl -fsS "$ORIGIN/owner/backup" -H "Authorization: Bearer $OWNER_BACKUP_SECRET" --data-binary @backup.ndjson
curl -fsS "$ORIGIN/owner/backup/$ID" -H "Authorization: Bearer $OWNER_BACKUP_SECRET" -o restored.ndjson
```

The first command checks the archive's checksum and counts before it writes anything, and returns the `ID` of a separate object. That object receives no messages and runs no schedule. The second command exports it. Compare the counts in the first line of both files.

To recover a lost agent, send the archive to `/owner/backup?into=main`. This works only while the agent has no conversation. The restored agent answers you, but sends nothing on its own until you send `/deliveries enable`. Messages that were waiting at the time of the backup become `uncertain`, because the lost agent may have sent them.
