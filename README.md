# think-agent

A personal agent on Cloudflare Workers, built with [`@cloudflare/think`](https://github.com/cloudflare/agents/tree/main/packages/think) and used through Telegram.

## How it works

- Telegram sends each message to `POST /messengers/telegram/webhook` on the Worker. All other requests get a 404.
- The Worker checks the webhook secret, then passes the message to the `Assistant` Durable Object.
- Only private messages from `TELEGRAM_OWNER_ID` reach the agent. All other messages are dropped.
- The model is Claude Sonnet 5.6, called through AI Gateway. The gateway holds the Anthropic API key.

## Configuration

| Name | Local | Deployed |
| --- | --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | `apps/agent/.env` | Shell environment, or a GitHub Actions secret |
| `CLOUDFLARE_API_TOKEN` | Not needed after `cf auth login` | GitHub Actions secret |
| `TELEGRAM_BOT_TOKEN` | `apps/agent/.env` | Worker secret |
| `TELEGRAM_OWNER_ID` | `apps/agent/.env` | Worker secret |
| `TELEGRAM_WEBHOOK_SECRET` | `apps/agent/.env` | Worker secret |
| Anthropic API key | AI Gateway | AI Gateway |

## Set up

1. Create a Telegram bot with [@BotFather](https://t.me/BotFather). Do not reuse a bot that another program uses: a bot has one webhook, and polling stops while it is set.
2. In the Cloudflare dashboard, create an AI Gateway named `think-agent`, turn on authentication and BYOK-only mode, and add the Anthropic key under **Provider Keys**.
3. Run `pnpm install`.
4. In `apps/agent`, copy `.env.example` to `.env` and fill in the values. To generate the webhook secret, run `node -e 'console.log(crypto.randomUUID())'`.
5. Deploy the Worker.
6. In `apps/agent`, register the webhook with the Worker's URL:

   ```sh
   set -a; . ./.env; set +a
   curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
     -d url="https://<worker-host>/messengers/telegram/webhook" \
     -d secret_token="$TELEGRAM_WEBHOOK_SECRET" \
     -d 'allowed_updates=["message"]'
   ```

## Commands

Run these in `apps/agent`.

| Command | Purpose |
| --- | --- |
| `pnpm check` | Check formatting, lint, and types |
| `pnpm test` | Run the tests. They use a fake Telegram and a fake model |
| `pnpm dev` | Run locally. Model calls go to the real gateway and cost money |
| `pnpm run deploy --secrets-file <file>` | Deploy and upload the Worker secrets from a Git-ignored file, such as `.env.secrets` |

Telegram cannot reach a local server. While `pnpm dev` runs, send it an update yourself. The reply arrives in Telegram:

```sh
set -a; . ./.env; set +a
curl http://localhost:5173/messengers/telegram/webhook \
  -H "x-telegram-bot-api-secret-token: $TELEGRAM_WEBHOOK_SECRET" \
  -d '{"update_id":1,"message":{"message_id":1,"date":1800000000,"text":"Hello","from":{"id":'$TELEGRAM_OWNER_ID',"is_bot":false,"first_name":"Owner"},"chat":{"id":'$TELEGRAM_OWNER_ID',"type":"private"}}}'
```
