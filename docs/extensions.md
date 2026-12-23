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

### Sign in with OAuth

For GitLab, send `/mcp add gitlab https://gitlab.com/api/v4/mcp`, open the link in the reply and approve. Then send `/mcp tools gitlab`. When a sign-in expires and can't be renewed, or a tool needs more access than you granted, the agent sends you a new link. `/mcp reconnect NAME` also gives one after an expired sign-in.

The agent is `Think Agent` to the authorization server. It identifies itself in the first of these ways that applies:

1. A client that you registered, if `MCP_OAUTH_CLIENTS` has one for the server's issuer.
2. A [Client ID Metadata Document](https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/), which the Worker serves at `/oauth/client.json`, if the server takes one. This needs https, so local development skips it.
3. Dynamic Client Registration.

To register a client by hand, create an application at the provider with the redirect URI `https://YOUR-WORKER-HOST/mcp/callback`, and for GitLab the scope `mcp`. Then set the Worker secret `MCP_OAUTH_CLIENTS`, in `infra/.env` or as a repository secret, to JSON by issuer, and deploy:

```json
{ "https://gitlab.com": { "client_id": "...", "client_secret": "..." } }
```

`client_secret` is optional. Never send a client secret in Telegram. A value that isn't of this form is logged and ignored.

For GitHub's remote MCP server, register a [GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) with the callback URL above. Choose only the repository permissions the tools need, and install the app on the account or organization and repositories you intend to use. An organization may require approval before it can be used. Put the app's client ID and client secret in the Worker secret under the issuer `https://github.com/login/oauth`. A GitHub OAuth App is an alternative, but its scopes grant broader access. Do not paste either secret into Telegram.

The full server is `https://api.githubcopilot.com/mcp/`. GitHub also offers narrower endpoints, including `https://api.githubcopilot.com/mcp/readonly` and `https://api.githubcopilot.com/mcp/x/issues/readonly`. See [GitHub's remote server guide](https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md) for the available endpoints.

A sign-in belongs to the host name it was made on. After you [change the domain](../README.md#configuration), send `/mcp reconnect NAME` and sign in again, and give an application that you registered by hand the new redirect URI.

### Skills of a server

A server can serve skills over MCP. Each is off until you turn it on.

| Command | Result |
| --- | --- |
| `/mcp skills NAME` | Lists the server's skills as `on`, `off` or `changed` |
| `/mcp skills NAME SKILL` | Shows a skill's URI, the names of its files and its `SKILL.md`, and the command that turns on what you reviewed |
| `/mcp use NAME SKILL [CODE]` | Turns it on as it is now. With the code from the review, only if it is still what you reviewed |
| `/mcp drop NAME SKILL` | Turns it off, also while the server is down |

`SKILL` is a name or a URI, and `*` stands for every skill. Give the URI when several skills share a name. The prompt lists the skills that are on, and the model reads their files with `mcp`. A file that changed since you turned the skill on is refused until you run `/mcp use` again. A skill whose files are marked `dynamic` can't be turned on, because your approval would not cover its content. A server's skill grants no permission.

The MCP files extension isn't supported. It is an experimental draft that no SDK release implements.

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
