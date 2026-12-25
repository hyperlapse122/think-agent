# think-agent

A personal agent on Cloudflare Workers, built with [`@cloudflare/think`](https://github.com/cloudflare/agents/tree/main/packages/think) and used through Telegram.

[Operations](docs/operations.md) · [Extensions](docs/extensions.md) · [Architecture and development](docs/platform.md) · [Parity with Hermes and OpenClaw](docs/parity.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## How it works

- Telegram sends each message to `POST /messengers/telegram/webhook` on the Worker. `GET /healthz` returns the release. `/mcp/callback` finishes a sign-in to an MCP server, and `/oauth/client.json` describes the agent to that server's authorization server. `/events/webhook` and `/owner/chat` work once they have a secret. Other routes return 404.
- The Worker checks the webhook secret, then passes the message to the `Assistant` Durable Object.
- Only private messages and button presses from `TELEGRAM_OWNER_ID` reach the agent. All other messages are dropped.
- The default model is Claude Sonnet 5.6, called through AI Gateway. The gateway holds the Anthropic API key.
- The agent searches the web with [Exa](https://exa.ai) through the same gateway. The gateway holds your Exa API key, so Exa bills the searches to your account.
- Voice messages go to [ElevenLabs](https://elevenlabs.io) through the same gateway, which holds your ElevenLabs API key. This is [optional](#voice-photos-and-documents).
- The agent opens pages in [Browser Run](https://developers.cloudflare.com/browser-run/), so it can read pages that need JavaScript. PDFs, JSON, and anything the browser can't render are fetched directly.
- The agent keeps files in its own Durable Object storage. It can read, search, write, edit, and delete them, and they persist between conversations. It can also run JavaScript against them in a [Dynamic Worker](https://developers.cloudflare.com/dynamic-workers/) without network access.
- The agent's character is `SOUL.md`, a file in R2 that you and the agent can change. See [Character](docs/operations.md#character).
- The agent's memory is [Second Brain](https://github.com/hyperlapse122/second-brain), another Worker in the same account, reached through a service binding. Your other agents read what it saves, and it reads what they save.
- The prompt lists your standing preferences by title and shows the notes that fit your message. The model searches the rest with Think's `search_context`, and saves with Second Brain's `remember`. It is also offered `get`, `brief`, and `list_containers`. It looks up and calls the rest with `codemode`, a tool that runs JavaScript in a QuickJS sandbox inside the Durable Object. A script can use the web, file, memory and MCP tools under the same limits, and has no network access of its own.

## What it can do

Ask in plain words. `/model` changes the conversation model, fallback, effort, and models for compaction, delegation, monitors, scheduled reports, and background skill review. `/help` lists the commands. `/web_tools` manages built-in web search and fetch for chats, reports, and delegates. `/context` shows context usage for the open conversation, and `/compact` summarizes its older messages. `/status` shows what the agent did and what it cost, and `/stop` stops it. [Operations](docs/operations.md) describes the commands.

- **Reminders and reports.** "Remind me tomorrow at 9 to check the invoice" sends that text. "Every weekday at 08:00, summarize the news on X" runs with all tools. Times repeat in `OWNER_TIME_ZONE`, also through summer time. A run that is more than 24 hours late is skipped.
- **Delegated research.** The agent hands up to four tasks to agents that work in parallel, search the web and read your notes. The combined result arrives as a new message. Owners can also select [workspace files](docs/operations.md#delegate-workspace-files).
- **Monitors.** "Tell me when this page lists a new release" checks the page every few minutes. The secret iCalendar address of a calendar works too. The model runs only when the page changed. Findings wait until `OWNER_QUIET_HOURS` end.
- **Browser.** For pages that need clicks, forms or a sign-in, the agent asks for a session of 30 minutes on named domains. See [Operations](docs/operations.md#browser-sessions).
- **Terminal client.** Follow, continue and stop the `main` conversation outside Telegram. See [Operations](docs/operations.md#terminal-client).
- **Approval.** Deleting notes, using a browser, or calling an MCP tool that you didn't trust, waits for your **Approve** or **Reject** for up to 24 hours.
- **Checkpoints.** The agent can save its files before a risky change, compare them and put them back.
- **Search.** It finds exact words in the whole conversation, also in parts that a summary replaced.
- **Conversations.** `/new trip` opens a separate conversation, which shares the files, notes and tools with the others. [Operations](docs/operations.md#conversations) lists the commands.
- **MCP servers and skills.** See [Extensions](docs/extensions.md).

Use `/deliveries` to check failed or uncertain reminders, reports and findings. An uncertain message may already have arrived. You can resend a delivery only when its original destination matches the current owner configuration.

## Set up

1. Create a Telegram bot with [@BotFather](https://t.me/BotFather). Do not reuse a bot that another program uses: a bot has one webhook, and polling stops while it is set.
2. In the Cloudflare account, turn on R2 and set up a `workers.dev` subdomain. The account also needs a Secrets Store, and Dynamic Workers need the [Workers Paid plan](https://developers.cloudflare.com/dynamic-workers/pricing/).
3. Create a Cloudflare API token with these permissions, all **Edit**: **Workers Scripts**, **AI Gateway**, **Secrets Store**, and **Workers R2 Storage**.
4. Run `pnpm install`.
5. Copy `infra/.env.example` to `infra/.env` and fill in the values. You need an Anthropic API key and an Exa API key. [Voice messages](#voice-photos-and-documents) also need an ElevenLabs API key.
6. Deploy [Second Brain](https://github.com/hyperlapse122/second-brain) to the same account, or set `MEMORY_ENABLED=false` in `infra/.env`.
7. Deploy:

   ```sh
   infra/deploy.sh apply
   ```

`infra/deploy.sh` needs `bash`, `curl`, `jq`, and Terraform. `mise install` provides Terraform. The script builds the Worker, then Terraform creates the Worker, the AI Gateway with your provider keys, and the Telegram webhook. To preview the changes, run `infra/deploy.sh plan`.

Terraform state holds the secrets. It is stored in the private R2 bucket `think-agent-tfstate`, which the script creates. Set `TF_STATE_BUCKET` to use another name.

## Configuration

| Name | Deploy | Local development |
| --- | --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | `infra/.env` | `apps/agent/.env` |
| `CLOUDFLARE_API_TOKEN` | `infra/.env` | Not needed after `cf auth login` |
| `ANTHROPIC_API_KEY` | `infra/.env` | Not needed: the gateway holds it |
| `EXA_API_KEY` | `infra/.env` | Not needed: the gateway holds it |
| `ELEVENLABS_API_KEY`, for voice messages | `infra/.env` | Not needed: the gateway holds it |
| `TELEGRAM_BOT_TOKEN` | `infra/.env` | `apps/agent/.env` |
| `TELEGRAM_OWNER_ID` | `infra/.env` | `apps/agent/.env` |
| `TELEGRAM_WEBHOOK_SECRET` | Generated by Terraform | `apps/agent/.env`, any random string |
| `MCP_OAUTH_CLIENTS`, optional [OAuth clients](docs/extensions.md#sign-in-with-oauth), including [GitHub Apps](docs/extensions.md#connect-github-with-a-github-app) | `infra/.env` | `apps/agent/.env` |

These settings are optional. To deploy, set them in `infra/.env` or as GitHub Actions variables. For `pnpm dev`, set them in `apps/agent/.env`. A change takes effect on the next deployment.

| Name | Default |
| --- | --- |
| `WORKER_NAME` | `think-agent` |
| `PUBLIC_HOSTNAME` | Unset |
| `AI_GATEWAY_ID` | `think-agent` |
| `ASSISTANT_MODEL` | `claude-sonnet-5-6` |
| `ASSISTANT_EFFORT` | `medium` |
| `MEMORY_ENABLED` | `true` |
| `SECOND_BRAIN_WORKER` | `second-brain` |
| `SECOND_BRAIN_CONTEXT_WORKSPACE` | `personal` |
| `OWNER_TIME_ZONE` | `UTC` |
| `WEB_SEARCH_FALLBACK` | Unset |
| `OWNER_QUIET_HOURS` | Unset |
| `CONVERSATION_RETENTION_DAYS` | Unset |
| `RUN_TOKEN_BUDGET` | `1000000` |
| `DAILY_TOKEN_BUDGET` | `5000000` |
| `SKILL_REVIEW_TOKEN_BUDGET` | `0` |
| `MODEL_PRICES` | Unset |
| `ASSISTANT_MAX_OUTPUT_TOKENS` | Unset |
| `ASSISTANT_FALLBACK_MODEL` | Unset |
| `ASSISTANT_FALLBACK_TOOLS` | `false` |
| `ASSISTANT_FALLBACK_ROUTES` | Unset |
| `TELEGRAM_OWNER_MEDIA` | `false` |
| `TRANSCRIPTION_MODEL` | `scribe_v3` |
| `SPEECH_MODEL` | `eleven_v4_turbo` |
| `SPEECH_VOICE` | `JBFqnCBsd6RMkjVDRZzb` |

- `PUBLIC_HOSTNAME` is a domain of your own for the Worker, such as `agent.example.com`, without `https://`. Its zone must be in the same Cloudflare account. Deploying attaches it, and points the Telegram webhook to it after `/healthz` answers there, which can take a few minutes for a new domain. The `workers.dev` address stays on, so existing callers keep working. OAuth sign-ins use the domain that you talk to the agent on. If a deployment that changes or removes the domain fails halfway, Telegram can't reach the agent until a deployment succeeds.
- `MEMORY_ENABLED` is `true` or `false`. With `false`, the Worker has no Second Brain binding, and the agent has no memory tools.
- `SECOND_BRAIN_WORKER` is the name of the Second Brain Worker.
- `SECOND_BRAIN_CONTEXT_WORKSPACE` is the slug of the workspace whose notes the prompt shows without being asked.
- `OWNER_TIME_ZONE` is your IANA time zone name, such as `Europe/London`. The agent reads today's date in this zone.
- `WEB_SEARCH_FALLBACK` is `ceramic` or `linkup`, a second search provider for when Exa fails. AI Gateway credits pay for its searches, so add credits first.
- `OWNER_QUIET_HOURS` is a range such as `22:00-07:00` in that zone. Findings of monitors wait until it ends.
- `CONVERSATION_RETENTION_DAYS` deletes a named conversation that nobody used for so many days. Unset keeps all of them.
- `RUN_TOKEN_BUDGET` and `DAILY_TOKEN_BUDGET` stop a run and all runs of a day. They count fallbacks and delegated agents, and cached input as a tenth. The agent tells you when it stops.
- `MODEL_PRICES` gives `/status` the cost in US dollars for a million tokens: `{"model-id":{"input":3,"cached":0.3,"output":15}}`.
- `ASSISTANT_MAX_OUTPUT_TOKENS` limits each model call.
- `ASSISTANT_FALLBACK_MODEL` is a Workers AI model that takes over once when the main model fails with a retryable error before any output. Set `ASSISTANT_FALLBACK_TOOLS=true` only if it supports tool calls. Otherwise, requests with tools stay on the main model.
- `ASSISTANT_FALLBACK_ROUTES` is an optional JSON array of models to try in order. See [Model settings](docs/operations.md#model-settings) for precedence, validation, and retry behavior.

The agent uses Second Brain as its own memory. The prompt always lists the titles of your standing preferences from the workspace `SECOND_BRAIN_CONTEXT_WORKSPACE`, up to about 6,000 characters. With each message, it adds up to four notes of that workspace that fit the message and that the model has not seen yet. For the second part, the agent sends the first 600 characters of the message to Second Brain's search. When a lookup takes longer than 1.5 seconds, the agent answers without it and keeps the preferences it had. A search that the agent starts itself covers every workspace.

A read that Second Brain marks as retryable runs one more time. A write runs once. If its response is lost, look in Second Brain before you ask for it again.

## Continuous integration

- `ci.yml` runs on every pull request. It checks formatting, lint, types, and the Terraform configuration, runs the tests, and builds the Worker. Each test suite has its own job, and they run in parallel. `main` requires the check `Format, lint, test, build, validate`, which passes only when every job succeeded.
- `deploy.yml` runs the same checks on every push to `main`, then publishes a [release](docs/platform.md#releases) and deploys. It needs these repository secrets: `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `ANTHROPIC_API_KEY`, `EXA_API_KEY`, `TELEGRAM_BOT_TOKEN`, and `TELEGRAM_OWNER_ID`. `MCP_OAUTH_CLIENTS` is an optional repository secret, and `PUBLIC_HOSTNAME` a repository variable.

## Local development

Copy `apps/agent/.env.example` to `apps/agent/.env` and fill in the values. Deploy once first, so that the AI Gateway exists. Then run these in `apps/agent`.

| Command | Purpose |
| --- | --- |
| `pnpm check` | Check formatting, lint, and types |
| `pnpm test` | Run the tests. They use a fake Telegram, model, web search, browser, and Second Brain |
| `pnpm dev` | Run locally. Model calls, web searches, and page rendering go to the real Cloudflare account and cost money. Memory calls go to your deployed Second Brain, and what the agent saves stays there |

Telegram cannot reach a local server. While `pnpm dev` runs, send it an update yourself. The reply arrives in Telegram:

```sh
set -a; . ./.env; set +a
curl http://localhost:5173/messengers/telegram/webhook \
  -H "x-telegram-bot-api-secret-token: $TELEGRAM_WEBHOOK_SECRET" \
  -d '{"update_id":1,"message":{"message_id":1,"date":1800000000,"text":"Hello","from":{"id":'$TELEGRAM_OWNER_ID',"is_bot":false,"first_name":"Owner"},"chat":{"id":'$TELEGRAM_OWNER_ID',"type":"private"}}}'
```

## Voice, photos and documents

Set `TELEGRAM_OWNER_MEDIA=true` in the agent's local `.env`, the deploy environment, or the GitHub Actions repository variables. It defaults to `false`. The Telegram bot token, webhook secret, and owner ID must already be configured. Only the owner's private chat can use the feature.

Deploying with it also needs `ELEVENLABS_API_KEY`, in `infra/.env` or as a repository secret. A key that is limited to Text to Speech and Speech to Text is enough. `SPEECH_VOICE` is the ID of the voice that `/speak` uses. Pick a voice for your language from ElevenLabs' [Voice Library](https://elevenlabs.io/voice-library), which needs a paid ElevenLabs plan. The default voice works on every plan.

- Send a voice note or an audio file up to 10 minutes and 6 MiB. ElevenLabs transcribes it with [Scribe](https://elevenlabs.io/docs/overview/capabilities/speech-to-text) and the assistant answers in the existing text conversation.
- Send a `text/plain` UTF-8 document up to 1 MiB. The caption and text enter the conversation for files up to 8 KiB. For larger files, the caption and a path enter the conversation, and the agent reads the file in pages from its workspace.
- Send a Word `.docx` document up to 2 MiB with a caption such as “Summarize this.” The Worker reads UTF-8 text from the main body, with paragraphs and table cells in document order. It skips headers, footnotes, comments, drawings, embedded files, and field instructions. Links in the extracted text carry no web-fetch permission.
- Send an Excel `.xlsx` document up to 2 MiB to summarize its visible worksheets. The Worker reads worksheet names and cell coordinates with shared and inline text, raw numbers, and booleans. Attach a caption to ask a question about the values.
- Send a photo, or a PDF, JPEG or PNG document, up to 3.5 MiB. The agent keeps it in `/workspace/inbox` and can open it again later. A file whose content does not match its type is rejected.
- Send `/speak <text>` to get an MP3 voice message for up to 1,000 characters from [ElevenLabs](https://elevenlabs.io/docs/overview/capabilities/text-to-speech). This command speaks the supplied text and does not add a conversation turn.

Text documents larger than 8 KiB are stored with their original bytes at `/workspace/inbox/<update-id>.txt` and remain available after a restart. Each line must fit in 256 KiB, as `read` pages at line boundaries. A page holds up to 2,000 lines or 256 KiB. The tool returns the next line and byte offset when another page is available. Split longer lines before uploading. The Worker rejects invalid UTF-8, NUL bytes, oversized files, and incomplete downloads when Telegram supplies the expected size. The assistant treats text attachments as reference material. Links inside a file or transcript grant no web-fetch access.

DOCX extraction uses the MIME type Telegram supplies. It accepts stored or deflated ZIP packages with the standard `word/document.xml` main part. It checks up to 256 archive entries and 16 MiB of declared expanded data. The content types, package relationships, and main XML together can expand to at most 2 MiB. Each XML part can contain up to 25,000 elements at 64 levels of nesting, with up to 128 attributes per element. The prepared message, including the caption, must fit in 8 KiB of UTF-8. The bot asks for a smaller, unencrypted document if extraction fails. It reads only the three XML parts and treats any extracted text as reference material.

XLSX extraction uses the MIME type Telegram supplies. It applies the same ZIP and XML limits as DOCX, with the 2 MiB expanded XML budget shared by the content types, package and workbook relationships, workbook, shared strings, and visible worksheets. It accepts up to 32 sheets and 4,096 shared strings. Cell coordinates must fit within column XFD and row 1,048,576. The Worker visits stored cells without filling in blank ranges. The 8 KiB prepared-message limit includes the caption and each reference to a shared string. A workbook that exceeds these limits, has no readable visible cells, or cannot be read gets a request for a smaller, unencrypted XLSX.

XLSX summaries omit hidden and very hidden sheets, formulas and their cached results, unsupported cell types, formatting, macros, and link destinations. Dates stored as numbers appear as their raw numeric values. The Worker reads the selected package parts locally, and URLs in cells grant no web-fetch permission. Other media types continue through Think’s Telegram handling.

The owner gets 20 media attempts per UTC day across these actions. Successful updates are deduplicated within the UTC day. Failed forwarding can retry and consumes another attempt. ElevenLabs bills its use to your account. Recordings and the text of `/speak` go to ElevenLabs, and the transcript or attachment text is stored in the conversation like other chat text.

After enabling on a live bot, send a short Telegram voice note, send `/speak Hello`, and send a photo with a question. Check that the bot plays the generated voice message, and can answer a follow-up about the photo. The Worker tests use fakes for Telegram and ElevenLabs.

## Capability reports

The agent uses the [connected GitHub MCP server](docs/extensions.md#connect-github-with-a-github-app)
to report missing capabilities in [hyperlapse122/think-agent](https://github.com/hyperlapse122/think-agent/issues).
Reports are **public**. Automatic reporting requires Issues write access and an enabled
GitHub connection where both `list_issues` and `issue_write` already run in auto mode.
Check the modes with `/mcp tools github` (use your connection name).
Granting auto mode to `issue_write` also permits other issue writes through that tool
without confirmation. Leave it in ask mode if you want to approve writes individually.
The reporter never changes permissions.

The agent can report a missing capability in a direct Telegram text message from the owner. Reports use
fixed phrases for the action, subject and reason. Requests outside that vocabulary
stay private. The agent checks open and closed issues and returns a link to a match
or a new issue. It can have up to five reports open at once.

## Owner event webhook

Set a dedicated, randomly generated `OWNER_EVENT_SECRET` in `infra/.env` for
local Terraform deployments or in the GitHub Actions repository secrets for CI
deployments. For Worker development, put it in `apps/agent/.env`. An unset or
empty secret disables the endpoint.

Send `POST /events/webhook` with the secret in `X-Owner-Event-Secret` and a UTF-8
JSON body such as `{"id":"backup-2026-12-23","text":"Backup completed"}`. Use a
stable ID across retries. IDs accept 1–80 ASCII letters, digits, underscores,
or hyphens. The body limit is 4 KiB and the trimmed message limit is 500
characters. The text goes to the owner's Telegram chat. With `"mode":"task"` in
the body, the agent treats the text as a request instead: it works on it with
all tools and sends the result.

HTTP 202 means queued. Concurrent requests with the same ID wait for the first
start, even if they specify different modes. After a successful start, duplicates
receive 200 for 24 hours. Duplicates do not extend that window. Use a new ID for
each new event because delivery and task records can outlive the window.

The webhook accepts up to 50 distinct IDs per rolling 24 hours. Starts in
progress reserve slots. At capacity, a new ID receives 429. A failed start
releases its slot. After a restart, an interrupted start keeps its slot until
you retry or the reservation expires after 24 hours.

Retry a 503 or a lost response with the same ID, mode and text. A retry can
repeat the queue operation if the Worker stopped before recording acceptance.
Each queue deduplicates by ID. HTTP 409 means an unfinished attempt used a
different mode. Retry in the original mode. Acceptance does not confirm Telegram
delivery. Check `/deliveries` for rejected messages.

With `OWNER_EVENT_ORIGIN` and `OWNER_EVENT_SECRET` already set in the command
environment, use the following commands to submit a JSON file or queue a sample notification.

```sh
node scripts/owner-event.mjs submit event.json
node scripts/owner-event.mjs test
```

## License

[MIT](LICENSE)
