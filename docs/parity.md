# Parity with Hermes Agent and OpenClaw

Parity means one working path for each capability on Cloudflare. It does not mean every provider, channel or option. The source comparisons are in [Hermes](hermes.md) and [OpenClaw](openclaw.md).

"Tested" means that the named suite in `apps/agent/test` passes with fakes. No row has passed a live test yet.

| Capability | Status | Acceptance test | Still open |
| --- | --- | --- | --- |
| Private chat, queue and stop | Tested | `telegram-restarts` | Live restart |
| Reminders, recurring jobs and delivery | Tested | `deliveries`, `telegram` | |
| Action approval | Tested | `approvals`, `mcp` | |
| Model fallback, usage and cost limits | Tested | `model`, `status` | |
| Diagnostics and behavior tests | Tested | `status` | |
| Delegated agents and sustained work | Tested | `delegate` | |
| Monitoring, calendars and event-driven work | Tested | `monitors`, `events` | |
| Transcript search | Tested | `transcript` | |
| Separate conversations | Tested | `conversations`, `transcript` | |
| Character, memory, skills and learning | Tested | `second-brain`, `scoped-memory`, `soul`, `skills` | Dated release evidence for `memory-recall` and `memory-isolation` in the Deploy summary. The correction trial is checked offline and awaits its first live result |
| MCP servers and skill files | Tested | `mcp`, `mcp-oauth`, `mcp-skills`, `skills` | A live OAuth sign-in |
| Voice, images and PDFs | Tested | `owner-media` | |
| Checkpoints | Tested | `checkpoints` | |
| Web research | Tested | `telegram` | |
| Interactive browser | Tested | `browser` | Blocked domains, which only the live service enforces |
| Second client | Tested | `client` | |

## Out of scope

| Capability | Reason |
| --- | --- |
| Shell and builds | They need a container beside the Worker, and the agent runs without one. It runs JavaScript on its files with `exec` |
| Second messaging channel | One owner needs one chat. The terminal client covers the case without Telegram |
| Desktop, camera and location | They need a machine outside Cloudflare. An MCP server on the device can add them |
| Trace export | `/status` shows why a run failed, and nobody reads the traces |
| Local models | They need a host outside Cloudflare |
| Credential pools | One owner uses one account for each provider |
| Several users or profiles in one agent | The product serves one owner |
| Themes, pets and research-scale batch runs | They add nothing to what the agent can do |
| Data import from Hermes Agent or OpenClaw | The owner starts fresh |
| Backup and restore | The owner chose to have no backups |
