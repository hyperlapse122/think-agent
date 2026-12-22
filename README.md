# think-agent

A personal agent on Cloudflare Workers, built with [`@cloudflare/think`](https://github.com/cloudflare/agents/tree/main/packages/think) and used through Telegram.

## How it works

- The Worker has no public endpoint. A cron trigger runs every minute, and the `Assistant` Durable Object long-polls Telegram for the next 55 seconds.
- Only private messages from `TELEGRAM_OWNER_ID` reach the agent. All other messages are dropped.
- The model is Claude Sonnet 5.6, called through AI Gateway. The gateway holds the Anthropic API key.

## Configuration

| Name | Local | Deployed |
| --- | --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | `apps/agent/.env` | Shell environment, or a GitHub Actions secret |
| `CLOUDFLARE_API_TOKEN` | Not needed after `cf auth login` | GitHub Actions secret |
| `TELEGRAM_BOT_TOKEN` | `apps/agent/.env` | Worker secret |
| `TELEGRAM_OWNER_ID` | `apps/agent/.env` | Worker secret |
| Anthropic API key | AI Gateway | AI Gateway |

## Set up

1. Create a Telegram bot with [@BotFather](https://t.me/BotFather). Do not reuse a bot that another program polls.
2. In the Cloudflare dashboard, create an AI Gateway named `think-agent`, turn on authentication and BYOK-only mode, and add the Anthropic key under **Provider Keys**.
3. Run `pnpm install`.
4. In `apps/agent`, copy `.env.example` to `.env` and fill in the values.

## Commands

Run these in `apps/agent`.

| Command | Purpose |
| --- | --- |
| `pnpm check` | Check formatting, lint, and types |
| `pnpm test` | Run the tests. They use a fake Telegram and a fake model |
| `pnpm dev` | Run locally. Model calls go to the real gateway and cost money |
| `pnpm run deploy --secrets-file <file>` | Deploy and upload the Worker secrets from a Git-ignored file, such as `.env.secrets` |

Cron triggers do not fire on their own in local development. While `pnpm dev` runs, poll once with:

```sh
curl -X POST 'http://localhost:5173/cdn-cgi/local/explorer/api/local/scheduled?worker=think-agent' \
  -H 'content-type: application/json' -d '{"cron":"* * * * *"}'
```
