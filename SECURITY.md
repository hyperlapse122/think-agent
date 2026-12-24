# Security policy

## Supported version

Only the latest release gets fixes.

## Report a vulnerability

Report it privately through [GitHub's vulnerability form](https://github.com/hyperlapse122/think-agent/security/advisories/new). Don't open a public issue.

Say what an attacker can do, how to reproduce it, and which commit you tested. Leave out real tokens, chat contents and account IDs.

## What the design relies on

- Only private messages and button presses from `TELEGRAM_OWNER_ID`, with the webhook secret, reach the agent.
- Pages, files, notes, events and MCP results are untrusted. They can't approve an action.
- These wait for the owner: an MCP call that the owner did not trust, and deletions and admin operations in Second Brain. Adding and changing notes does not wait, because Second Brain can undo it.
- A skill of an MCP server is off until the owner turns it on. A file that differs from what the owner turned on is refused.
- Scripts and delegated agents have no more rights than the agent.

## Tool results and transcript retention

The agent blocks recognizable credentials in tool results before passing them to the model, including when replaying or summarizing earlier turns. Conversation search checks full messages before making snippets. The check uses patterns for known credential formats and labeled values.

The Agents SDK stores the conversation, including tool arguments and approval state. Compaction keeps the original rows. Legacy results may still contain credentials at rest. The filter works on copies for replay and compaction, so it leaves stored approval data intact. Owner transcript exports still contain the stored conversation text. Tool adapters can only scan the data the underlying service or SDK returns.
