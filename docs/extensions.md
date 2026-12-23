# Extensions

## Connect an MCP server

A server's tools stay off until you turn on each one.

1. Send `/mcp add NAME URL`, for example `/mcp add docs https://docs.mcp.cloudflare.com/mcp`. The URL must use https and hold no key. If the server needs a sign-in, the reply has an OAuth link.
2. Send `/mcp tools NAME` to list its tools.
3. Turn tools on. `/mcp allow NAME TOOL` asks you before each call. `/mcp trust NAME TOOL` lets the agent call the tool at once, so use it only for tools that read. `*` stands for every tool.

| Command | Result |
| --- | --- |
| `/mcp` | Lists the servers and their state |
| `/mcp revoke NAME TOOL` | Turns a tool off |
| `/mcp disable NAME`, `/mcp enable NAME` | Turns all its tools off and on |
| `/mcp reconnect NAME` | Tries a failed server again, or gives a new sign-in link |
| `/mcp add NAME NEW_URL` | Replaces the server. Its tools start off again |
| `/mcp revert NAME` | Goes back to the earlier URL and its permissions |
| `/mcp remove NAME` | Forgets the server |

A tool whose description or input changes is off until you allow it again. Scripts follow the same permissions, and delegated agents can't use MCP. A server that takes only a fixed key isn't supported, because the key would stay in the Telegram chat.

## Review skill changes in Telegram

The prompt names the active skills. The assistant can use `skills` to read one on demand,
or propose a complete replacement with a reason. Ask it to propose an
improvement after testing a workflow. Store durable user facts, preferences,
and project knowledge in Second Brain. Skills are short procedural text.

- `/skills add URL` proposes the skill in a `SKILL.md` file in the [Agent Skills](https://agentskills.io) format.
  Use the raw file's https address. Only this file is imported, up to 20,000 characters, and none of
  the scripts or other files it names. The same command later proposes the newer version.
- `/skills pending` shows pending proposal IDs.
- `/skills review ID` displays the full proposal and its reason.
- `/skills approve ID` activates the proposal if its base revision still matches.
- `/skills reject ID` removes a pending proposal.
- `/skills undo REVISION` takes the current revision ID and restores the previous
  procedure as a fresh revision, or deactivates the first revision.

Only the authenticated owner in a private Telegram chat can use these commands.
Commands bypass model inference. Approvals and undo persist in the assistant's
Durable Object and apply to subsequent skill reads. Tool results already sent
to the model can remain in conversation history. Skills supply text only,
and change neither host grants nor executable code. The store accepts up to
10 pending proposals and 64 revision records before requiring maintenance.
An additional 64 records are reserved for undo.
