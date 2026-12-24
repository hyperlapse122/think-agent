# Extensions

## Connect an MCP server

A server's tools stay off until you turn on each one.

1. Send `/mcp add NAME URL`, for example `/mcp add docs https://docs.mcp.cloudflare.com/mcp`. The URL must use https and hold no key. If the server needs a sign-in, the reply has an OAuth link.
2. Send `/mcp tools NAME` to list its tools.
3. Turn tools on. `/mcp allow NAME TOOL` asks you before each call unless you saved an approval for that exact call. `/mcp trust NAME TOOL` lets the agent call the tool at once, so use it only for tools that read. `*` stands for every tool.

| Command | Result |
| --- | --- |
| `/mcp` | Lists the servers and their state |
| `/mcp revoke NAME TOOL` | Turns a tool off |
| `/mcp disable NAME`, `/mcp enable NAME` | Turns all its tools off and on |
| `/mcp reconnect NAME` | Tries a failed server again, or gives a new sign-in link |
| `/mcp add NAME NEW_URL` | Replaces the server. Its tools start off again |
| `/mcp revert NAME` | Goes back to the earlier URL and its permissions |
| `/mcp remove NAME` | Forgets the server |

A tool whose description or input changes is off until you allow it again. A pending approval applies only to the original server, tool definition, grant and input. If you replace or disable the server, revoke the tool or change its definition, request a fresh approval. Approvals created before the agent recorded these details also need a fresh request.

Scripts follow the same permissions, and delegated agents can't use MCP. A server that takes only a fixed key isn't supported, because the key would stay in the Telegram chat.

### Discover tools in chat or Code Mode

Ask the agent to find an MCP tool by what it does or by the name of its server. In Code Mode, use `list` to search for tools and `describe` to inspect the input schema of one result. Run these as separate scripts and substitute the server and tool from your results in the second script.

```js
return await tools.mcp({ request: { operation: "list", query: "주문 조회", limit: 5 } });
```

```js
return await tools.mcp({ request: { operation: "describe", server: "shop", tool: "find_order" } });
```

`list` without options returns an array of full definitions when the permitted catalog has at most 10 entries, fits within 8,000 serialized UTF-16 code units, and passes the content scans. Otherwise it returns a compact page with each tool's server, name, permission mode, and up to 200 code units of description. Compact pages contain up to 10 tools, sorted by server and then tool name.

Any of `query`, `server`, `limit`, or `offset` requests a compact page. A query accepts up to 200 UTF-16 code units. Every whitespace-separated term must appear in the server name, tool name, or safe description after Unicode normalization and lowercasing. `server` selects one exact connection. `limit` ranges from 1 to 10, and `offset` starts at 0. Repeat the same filters with `nextOffset` until it is `null`. Each page uses the current catalog, so restart at offset 0 if permissions or tools change while paging.

`describe` returns the current definition, including its complete input schema, for an exact server and tool pair. Definitions over 8,000 serialized UTF-16 code units are refused. Discovery uses the connection catalog and runs no MCP tools. Descriptions and schemas come from the server and are screened for credentials and misleading instructions. A tool in `auto` mode runs through `mcp` with `operation: "call"`. For `ask` mode, the agent calls `mcp_ask` directly so the owner can approve it.

### Reuse an exact approval

**Approve once** authorizes the pending call. For eligible ask-mode calls in an owner-started turn, **Allow in this conversation** also covers matching calls in that conversation until it is reset. **Allow always** covers matching calls in any owner-started conversation until revoked. Both options require the same server, sign-in and tool permission, tool definition, and exact arguments. Unattended turns still ask for one-time approval.

Send `/approvals grants` to see the saved IDs, tools, and scopes. Send `/approvals revoke ID` to stop reuse. Revocation also prevents a matching request that has yet to dispatch. It cannot recall a call that reached the server. To turn off the tool entirely, use `/mcp revoke NAME TOOL`.

### Sign in with OAuth

To choose OAuth scopes for a server, add a comma-separated list after its URL, for example `/mcp add example https://example.com/mcp issues:read,profile:read`. The sign-in reply shows the requested scopes. The server may require additional scopes for a tool, in which case sign in again using the new link. When the authorization server supports refresh tokens and advertises `offline_access`, it is included automatically. Omit the list to use the server's default scopes.

The agent renews tokens before they expire, including for disabled servers. Without an expiry it renews them daily. Use `/mcp` to see the last token update. Temporary failures are retried. A refused refresh sends you a new sign-in link. Remove a server to stop renewing its tokens.

For GitLab, send `/mcp add gitlab https://gitlab.com/api/v4/mcp`, open the link in the reply and approve. Then send `/mcp tools gitlab`. When a sign-in expires and can't be renewed, or a tool needs more access than you granted, the agent sends you a new link. `/mcp reconnect NAME` also gives one after an expired sign-in.

The agent is `Think Agent` to the authorization server. It identifies itself in the first of these ways that applies:

1. A client that you registered, if `MCP_OAUTH_CLIENTS` has one for the server's issuer.
2. A [Client ID Metadata Document](https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/), which the Worker serves at `/oauth/client.json`, if the server takes one. This needs https, so local development skips it.
3. Dynamic Client Registration.

To register a client by hand, create an application at the provider with the redirect URI `https://YOUR-WORKER-HOST/mcp/callback`, and for GitLab the scope `mcp`. Then set the Worker secret `MCP_OAUTH_CLIENTS`, in `infra/.env` or as a repository secret, to JSON by issuer, and deploy:

```json
{ "https://gitlab.com": { "client_id": "...", "client_secret": "..." } }
```

`client_secret` is optional. Never send a client secret in Telegram. The agent ignores an invalid configuration and logs an error without the value.

#### Connect GitHub with a GitHub App

GitHub supports neither dynamic registration nor Client ID Metadata Documents. Register a GitHub App to limit access by repository and permission. An OAuth App is an alternative, but its scopes can grant broader access.

1. Open the [prefilled GitHub App form](https://github.com/settings/apps/new?callback_urls%5B%5D=https%3A%2F%2FYOUR-WORKER-HOST%2Fmcp%2Fcallback&webhook_active=false&public=false&issues=read&pull_requests=read&contents=read). Give the app a unique name and a homepage URL. Replace `YOUR-WORKER-HOST` in the callback with your Worker's public hostname. Keep the path `/mcp/callback` and leave webhooks off.
2. The form requests read access to Issues, Pull requests and Contents for reading issues, reviewing pull requests and browsing files. Remove permissions you won't use. To create or edit issues, change Issues to read and write. Keep all permissions read-only if you only need to look things up.
3. Leave installation limited to your account. For a personal app that also needs an organization's repositories, choose **Any account**. Create the app.
4. In the app's settings, copy the **Client ID** (different from the App ID). Select **Generate a new client secret** and save it securely. Never send it in Telegram.
5. Under **Install App**, choose the account or organization, select **Only select repositories**, then choose the repositories and install. If GitHub offers a request instead, an organization owner must approve it. For a missing repository, check the installation's repository selection and your own access.
6. Add the GitHub entry to the existing `MCP_OAUTH_CLIENTS` secret and deploy. The secret replaces the whole map, so keep other issuers. For example, with GitLab already connected:

```json
{
  "https://gitlab.com": { "client_id": "GITLAB_CLIENT_ID", "client_secret": "GITLAB_SECRET" },
  "https://github.com/login/oauth": { "client_id": "GITHUB_CLIENT_ID", "client_secret": "GITHUB_SECRET" }
}
```

7. Send `/mcp add github https://api.githubcopilot.com/mcp/`, open the link and authorize the app. If the first attempt fails just after deployment, wait for the deployment to finish and send `/mcp reconnect github`.
8. Send `/mcp tools github`. Use `/mcp allow github TOOL` for writes so you can approve each call. Reserve `/mcp trust github TOOL` for reads. Anyone can put misleading instructions in a public issue or comment.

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

Set `SKILL_REVIEW_TOKEN_BUDGET` to a positive number to opt into background
review. The default is zero. After a direct owner turn that completes tool work
and gives a final answer, the reviewer can draft one reusable procedure from
the request and answer. It checks both for credentials and unsafe instructions,
and puts new proposals in `/skills pending`. Use `/skills approve ID` to make
the skill available or `/skills reject ID` to discard it.

In `/model`, select **Choose skill review model** to pick a dedicated model or
turn review off. By default, review follows the conversation model. Each review
uses one model with no tools, retries, or fallback. Your review choice applies
to new reviews. An in-progress review keeps its model. `/learn` uses the
conversation model.
It runs alongside reply delivery. Only one review can run at a time. Turns
that finish while the reviewer is busy are skipped. The separate token budget
is cumulative across days and deployments and counts input and output tokens
in full. The reviewer reserves capacity before each call and keeps that charge
if usage is missing. The ordinary daily and per-run limits also apply.
Stopping or resetting a conversation cancels its review. An interrupted review
is skipped on restart. It uses the existing conversation store and saves only
review bookkeeping and proposals.

The prompt names the active skills. The assistant can use `skills` to read one on demand,
or propose a complete replacement or partial edit with a reason. Ask it to propose an
improvement after testing a workflow. Store durable user facts, preferences,
and project knowledge in Second Brain.

A proposal can include up to 20,000 characters of instructions and four text
references of up to 4,000 characters each. Give each reference a unique path
under `references/`, such as `references/packing/checklist.md`. Directory
and file names use lowercase ASCII letters, digits, hyphens, and underscores.
Files end in `.md` or `.txt` and each path is at most 120 characters.
Supply the text of every reference with the proposal. Replacements include
the entire procedure and the references to keep.

The prompt and skill list show only approved names and descriptions. Reading
an approved procedure returns its revision ID and reference paths. The
assistant can then use `read_reference` with that ID and one path to read the
approved text. An update, undo, archive, or restore invalidates the previous
revision ID. A read by name returns the current approved revision. Include a
revision ID with `read` to require that specific active revision.

To change part of a local skill, ask the assistant to read the active revision
and propose a `patch` with the skill name, revision, exact text to match,
replacement text, and reason. Omit the reference path to edit the instructions.
To edit a reference, use its approved path from the same revision. The match
must occur exactly once in the chosen text. An empty replacement deletes the
matched text when the resulting file still meets the skill limits. The review
identifies the edited target and includes the complete resulting skill.

- `/skills add URL` proposes the skill in a `SKILL.md` file in the [Agent Skills](https://agentskills.io) format.
  Use the raw file's https address. Only this file is imported, up to 20,000 characters, and none of
  the scripts or other files it names. The same command later proposes the newer version.
- `/skills pending` shows pending proposal IDs.
- `/skills review ID` displays the full procedure, reason, and each
  reference path and its text. Reviews longer than 4,000 characters arrive
  as a Telegram attachment.
- `/skills approve ID` activates the proposal if its base revision still matches.
- `/skills reject ID` removes a pending proposal.
- `/skills undo REVISION` takes the current revision ID and restores the previous
  procedure as a fresh revision, or deactivates the first revision.
- `/skills archive REVISION` hides an active local skill and invalidates its
  pending proposals. Open `/skills` to archive by name.
- `/skills archived` lists archived names and their restore IDs.
- `/skills restore REVISION` restores the approved instructions and references
  after running the current safety checks. Use the ID from `/skills archived`.
- `/skills usage` shows the read count, last use in UTC, and pin or stale status
  for active local skills. Open **Skill usage** from `/skills` for the same view.
- `/skills pin REVISION` keeps a skill out of stale status. Use
  `/skills unpin REVISION` to let its last use determine its status again.
  Use the current revision ID or the button in **Skill usage**.

### Consolidate two local skills

1. Open **Find overlapping skills** from `/skills`, or run `/skills overlaps`.
   It lists up to eight pairs of approved, active, unpinned local skills in
   alphabetical order. Pairs share at least two terms and at least half of the
   distinct terms in their names and descriptions. You can also choose two
   active revision IDs from `/skills usage`.
2. Run `/skills consolidate FIRST_REVISION SECOND_REVISION NEW_NAME`. Choose
   a fresh name. The proposal combines instructions in the order you give and
   includes references from both skills. It includes identical references at
   the same path once. If a path has different contents, edit a source before
   retrying. The combined instructions and references must fit the usual limits.
3. Run `/skills review ID` to see the combined instructions, references, and both
   source revisions. Use `/skills approve ID` to activate the combined skill and
   archive both originals together, or `/skills reject ID` to discard the proposal.
   Approval checks that both source revisions are still active and unpinned
   and the new name is still available.
4. To reverse the approval, use `/skills undo REVISION` with the active
   combined revision. Undo deactivates the combined skill and restores both
   originals with fresh revision IDs and their previous usage counts. Undo
   later edits to the combined skill first. If one
   original has already been restored or changed, manage the remaining
   original with `/skills archived` and archive the combined skill separately.

Consolidation uses the existing skill scans and storage limits. Approval
uses three revision records and the usual undo reserve. The commands use
local skill text without a model call.

### Usage and retention

A use is a successful read of the procedure through the local `skills` tool.
Reference reads, owner previews, listings, rejected reads, and release smoke
fixtures do not count toward owner usage. An unpinned skill is stale once
30 full days have elapsed since its last recorded use. Skills with no recorded
read show **No recorded use** and have no stale status. The count starts when
tracking is deployed. Updates, undo, archive, and restore preserve counts
and pins by skill name. Stale status does not archive a skill.

An archived name stays reserved for its approved skill. Restore it before
proposing or importing an update. The assistant sees archived skills neither in
its prompt nor through the skills tool. Restore starts a fresh revision history
for undo. An undo can return to the restored version after a later edit, or
deactivate the restored version itself.

Only the authenticated owner in a private Telegram chat can use these commands.
The `/skills` commands bypass model inference. Approvals and undo persist in the assistant's
Durable Object and apply to subsequent skill reads. Tool results already sent
to the model can remain in conversation history. Skills supply text only,
and change neither host grants nor executable code. The store accepts up to
10 pending proposals and 64 revision records, with an additional 64 records
for undo. Proposals and approvals reserve undo space within the
600,000-character storage budget. Each undo records a new
revision ID and reuses the stored instructions and references, so you can
undo successive replacements even when the store cannot accept new proposals.
If a legacy store was already too full to reserve that space, undo records
use a separate bounded KV value until the records fit together. The same
revision count applies, and the original procedures stay in the skill store.
Archive and restore reuse the skill's revision slot. A bounded set of metadata
records holds lifecycle changes for full stores without using undo space.

### Propose a skill with `/learn`

Use `/learn` from the authenticated Telegram owner chat. Choose one source.

- `/learn https://example.com/raw/SKILL.md` reads one public HTTPS file. Use a
  direct URL to raw UTF-8 text on the default HTTPS port. Redirects, private
  hosts, HTML, and URLs with credentials are refused.
- `/learn /workspace/notes.txt` reads one regular UTF-8 `.txt` or `.md` file
  from the workspace. The path must start with `/workspace/`. Links and
  parent-directory segments are refused.
- `/learn conversation` uses up to 24 recent text messages you sent in the open
  conversation. It skips oversized messages, background turns, attachments,
  assistant replies, tool results, hidden prompts, and messages flagged by the
  credential or instruction scan. Switching or resetting the conversation
  while the command runs cancels the proposal.

Each source is limited to 20,000 bytes. A `SKILL.md` file or text with skill
frontmatter goes straight to review. For other text, the selected primary
model extracts a reusable procedure in one metered call with up to 1,200
output tokens, subject to the existing budget and output cap. The call has
no tools, fallback, or automatic retries. The source text goes to that
model provider. The scans recognize common credential and instruction patterns.

The reply shows the pending proposal. Read the full text with `/skills review ID`,
then use `/skills approve ID` to activate it or `/skills reject ID` to discard it.
`/learn` imports one procedure and leaves linked reference files and scripts
unloaded. If another revision changes the skill during drafting or review,
run `/learn` again to propose against the current revision.

### Check a repository skill for updates

Import a public raw GitHub file with
`/learn https://raw.githubusercontent.com/OWNER/REPO/REF/path/SKILL.md`.
Use a direct URL without a query string. The review shows the source URL
and SHA-256 fingerprint of the downloaded file. Approval stores both with
the revision.

Run `/learn refresh NAME` in the authenticated owner chat to check the
source of an active revision. Find the name with `/skills usage`. The command
reads the same URL within the existing `/learn` limits and reports when the
file is unchanged. A changed file with the same skill name becomes a proposal
you can approve or reject with `/skills`. If the skill changes during the check
or before approval, run the check again against the current revision.

Each check reads only that one file through public HTTPS, with redirects
disabled. Linked files and scripts stay unloaded. Checks run on request and
use no model. Revisions created by ordinary imports or local edits need a new
raw GitHub import to enable refresh. Undo restores the source and fingerprint
of the revision it brings back.

## When the credential scan blocks a skill

The scan recognizes common credential formats, inline assignments, and
authorization headers. Use placeholders such as `<your-api-key>` or
`${API_KEY}` in skills. Use a URL without credentials to import a file.

- Reject a blocked local proposal with `/skills reject ID` and submit a clean
  version for review. Use `/skills undo REVISION` if the previous version is
  clean, or approve a new version to replace the active skill.
- For MCP skills, drop the skill, remove the credential from the source,
  and review it again. The agent checks companion files when it reads them.

The scan can miss unfamiliar formats and encodings. It leaves source
files and historical records in place, including chat transcripts.
If a real credential appeared in a skill or chat, revoke or rotate it.

## When the instruction scan blocks content

The agent scans SOUL.md, local skills, MCP skills, and Second Brain notes for
common instruction overrides, approval bypass requests, secret disclosure
requests, and model role markers. It checks new SOUL.md writes, skill proposals
and activations, and note edits made through the agent. It also checks text
loaded for model use, including stored revisions, cached context, skill
companion files, and instruction-related tool calls and results carried into
turns or summaries. If a new summary matches, the agent keeps the existing
history. The agent withholds older summaries that match before model use.
A blocked write leaves the previous revision in place.
The scan reports a fixed message without quoting the matched text.

- For SOUL.md, the agent uses its default character when the stored text is
  blocked. Try `/soul undo`. If that revision also fails, review and edit
  `SOUL.md` in the configured R2 bucket.
- For local skills, reject a blocked proposal with `/skills reject ID`. Submit
  a revised version through the same review process. Use `/skills undo REVISION`
  to roll back a blocked active skill when the prior revision passes.
- For MCP skills, use `/mcp drop NAME SKILL`, correct the source files, then run
  `/mcp skills NAME SKILL` and use the approval command from that review.
- For memory, edit or deprecate the source note in Second Brain. A memory tool
  call can withhold its whole response when one note matches.

The scan matches text patterns and can miss unfamiliar wording or flag a
benign quotation. Rephrase a false positive and submit it through the normal
review process. Earlier chat messages can retain text from before the scan.
Use `/reset` to start with fresh conversation history when suspect content
was already discussed. The scan has no effect on owner approval, tool
permissions, or the verification of MCP skill files.

## Proposed plugin tools

The [plugin contract](plugin-contract.md) describes a future isolated tool. Plugin registration is unavailable today.
