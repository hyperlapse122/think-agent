# Security policy

## Supported version

Only the latest release gets fixes.

## Report a vulnerability

Report it privately through [GitHub's vulnerability form](https://github.com/hyperlapse122/think-agent/security/advisories/new). Don't open a public issue.

Say what an attacker can do, how to reproduce it, and which commit you tested. Leave out real tokens, chat contents and account IDs.

## What the design relies on

- Only private messages and button presses from `TELEGRAM_OWNER_ID`, with the webhook secret, reach the agent.
- Pages, files, notes, events and MCP results are untrusted. They can't approve an action.
- An action outside the agent waits for the owner, unless the owner trusted that MCP tool.
- Scripts and delegated agents have no more rights than the agent.
