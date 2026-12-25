# Telegram dependencies in the Think messenger contract

At `c795959`, Think handles ordinary chat replies. The Worker handles commands and button presses before Think sees a message. Scheduled sends also bypass the messenger. Registering another adapter would leave those paths pointed at Telegram.

## What the SDK supplies

On 2026-12-25, the installed [Think 0.26.0](https://www.npmjs.com/package/@cloudflare/think/v/0.26.0) and the published [0.26.1](https://www.npmjs.com/package/@cloudflare/think/v/0.26.1) had identical `MessengerDefinition` declarations and bundled `docs/messengers.md` files. To repeat the comparison, locate the interface in each package's `dist/manager*.d.ts` and compare the guide separately.

The [Cloudflare messenger guide](https://github.com/cloudflare/agents/blob/main/docs/think/messengers.md) describes Chat SDK adapters, webhook routing and recovery. Each entry in `getMessengers()` supplies an adapter, adapter name, provider and user name. Optional hooks verify requests, normalize events (`toEvent`), select event types (`respondTo`) and resolve the conversation. The adapter can declare message length, edits, streaming, actions, attachments and ephemeral replies in `MessengerCapabilities`. These flags do not route the Worker’s direct API calls. Think runs a managed chat turn and can post or edit replies after recovery. The interface leaves owner authorization, approval records and scheduled destinations to the application.

## Private owner authorization

The Worker verifies the Telegram webhook secret before reading the update. The Telegram adapter then supplies the provider label and pairs `TELEGRAM_OWNER_ID` with that same provider. Both messages and button presses pass through [the shared owner check](../packages/channels/src/index.ts). It requires a private chat and exact matches for the configured provider and sender ID, both of which must be nonblank. Provider labels in the payload have no authority, and a sender from another provider cannot inherit the Telegram owner's access by matching their ID. A denied update with a valid secret receives an empty 200 response before Assistant dispatch.

## Current paths and test evidence

Source names below are relative to [apps/agent/src](../apps/agent/src/). Suite names are relative to [apps/agent/test](../apps/agent/test/) and end in `.test.ts`.

| Path | Implementation | Suites |
| --- | --- | --- |
| Identity | `index.ts` accepts POST at `/messengers/telegram/webhook`. A bad secret gets 401. In `telegram.ts`, `ownerMessage` passes the provider, sender and private-chat flag to `routeOwnerMessage`. After authorization the helper returns session `main` and extracts URLs from text or caption. | `channels`, `telegram` |
| Commands | `index.ts` calls `Assistant.ownerInput` before `accept`. A command reply goes through `telegram.ts` directly. The Worker records unsuccessful replies through `failedReply` except for transcripts and goal commands. | `telegram`, `menus`, `owner-goals` |
| Buttons | `ownerPress` in `telegram.ts` applies the same owner check to the callback sender and chat. `index.ts` dispatches `menu:` to `menuPress`, edits eligible messages and answers the callback. `Assistant.ownerPress` routes reset confirmations to `conversations.ts` and other decisions to `approvals.ts`. | `telegram`, `menus`, `conversations`, `approvals` |
| Approvals | `Approvals.press` parses the choice and ID. A pending request binds the execution to its conversation. Choices include approve once, reject and, where offered, allow in this conversation. The assistant schedules idempotent `applyDecision` after recording the decision. File edits retain the original message. | `approvals`, `delegate-files` |
| Chat | `Assistant.getMessengers` wraps the Telegram adapter with `withSafeMarkdown`, native streaming and `messageParts`. In `conversations.ts`, `replyTarget` uses the message ID to select self or a named `Conversation` facet. The operation ID parser in `assistant.ts` assumes Telegram's numeric IDs. Facets share the root workspace, budgets and schedules. | `conversations`, `telegram-restarts` |
| Jobs | `reminders.ts` and `assistant.ts` separate job execution from notification. The `deliver@v1` task calls `deliveries.ts`. A delivery key identifies the outgoing work. `sendMessage` uses the configured Telegram owner as destination. | `manual-reminders`, `recurring-reminders`, `deliveries` |
| Terminal | `client.ts` checks a bearer secret for the WebSocket upgrade at `/owner/chat`. The client can follow and stop a Telegram turn on `main`. It cannot approve actions. | `client` |
| Events | `events.ts` checks `x-owner-event-secret` at `/events/webhook` and deduplicates by event ID. The default `notify` forwards text. `task` starts work on the owner's behalf. Neither mode authenticates a chat sender. | `events` |

### Command inventory

[commands.json](../apps/agent/src/commands.json) lists the public commands. The handlers in `assistant.ts` and `menus.ts` determine which commands accept arguments or open buttons.

- Help and operations include `/help`, `/status`, `/doctor`, `/reminders`, `/monitors` and `/deliveries`.
- Conversation controls include `/stop`, `/continue`, `/resume`, `/new`, `/context`, `/compact`, `/search`, `/reset` and `/export`.
- Work and permissions include `/delegate_files`, `/tasks`, `/goal` and `/approvals`.
- Settings and tools include `/model`, `/web_tools`, `/browser`, `/soul`, `/skills`, `/learn` and `/mcp`.

The menu omits several inputs. `assistant.ts` also handles `/chat`, `/chats` and `/search_view`. With owner media enabled, `owner-media.ts` handles `/speak`.

### Delivery failures

The queue splits text into 4,000-character parts and puts buttons on the last part. It persists `sending` before the network call. A restart that finds this state marks the result `uncertain`. A second send could duplicate a message. The owner can inspect failed and uncertain deliveries with `/deliveries` and request a resend.

For ordinary formatted sends, `telegram.ts` retries a definite failure as plain text. It never uses that fallback for an uncertain result. Telegram error 429 supplies a retry delay. The queue waits at least one second and fails on the fifth rejection or a delay over one hour. These rules apply to queued sends. Think manages streamed chat recovery separately. See `deliveries` and `telegram-restarts`.

### Attachments and voice

With `TELEGRAM_OWNER_MEDIA` enabled, `Assistant.handleOwnerMedia` tracks update IDs and limits attempts to 20 per UTC day. `owner-media.ts` downloads by Telegram file ID and bounds the response body. The `owner-media`, `text-attachment-smoke` and `document-smoke` suites cover this path.

| Input | Application limit |
| --- | --- |
| Voice and audio | 6 MiB and 10 minutes. Transcript limit of 20,000 characters. Speech replies take up to 1,000 characters. |
| UTF-8 text | 1 MiB. Up to 8 KiB goes inline. Larger files go to `/workspace/inbox` with a 256 KiB limit per line. |
| PDF, JPEG, PNG | 3,670,016 bytes and a matching file signature. |
| DOCX, XLSX | 2 MiB per file and an 8 KiB input budget after extraction. See `office-document.ts`, `docx.ts` and `xlsx.ts`. |

Export uses Telegram's `sendDocument`. Delegation has a separate selection boundary in `delegate-files.ts`. The owner can select up to four UTF-8 Markdown or text files of at most 8 KiB each. See `delegate-files`.

## Proposed checks for an offline test channel

These checks describe gaps for [#95](https://github.com/hyperlapse122/think-agent/issues/95). No test channel exists in this change.

1. Use a fake adapter with a distinct secret. Reject invalid signatures, group messages, missing senders and a foreign sender whose ID matches the Telegram owner. Assert zero turns and sends.
2. Replay duplicate updates and identical message IDs from different providers. Switch conversations before recovery. Verify one turn per event and a reply to the original target. Exercise nonnumeric IDs and stop a queued turn.
3. Capture commands, edits, callback acknowledgments and scheduled sends. Assert zero Telegram calls. Replay expired, repeated and wrong-conversation decisions. Without authenticated actions, leave approval unavailable. Plain chat text must never grant permission.
4. Disable streaming and edits. Check ordered plain text within the adapter limit. Simulate rate limits, permanent rejection and a restart after sending. Verify that ambiguous sends stay uncertain and that resends retain their destination.
5. Disable file transfer and verify an explicit unsupported response without forwarding private content elsewhere. With fake transfers, test each size boundary, false metadata and interrupted downloads. Rerun terminal and event tests to check that their authority stays unchanged.

## Decisions for the owner

The owner still needs to choose which provider to enable, how to bind an account, whether conversations share history, and where scheduled work and approval requests go. A text-only trial could omit buttons and files. Any alternate approval route would need its own authorization design. Runtime configuration [#101](https://github.com/hyperlapse122/think-agent/issues/101) depends on the channel foundation in #95.
