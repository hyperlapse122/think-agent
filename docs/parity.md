# Parity with Hermes Agent and OpenClaw

Parity means one working path for each capability on Cloudflare. It does not mean every provider, channel or option. The source comparisons are in [Hermes](hermes.md) and [OpenClaw](openclaw.md).

"Tested" means that the named suite in `apps/agent/test` passes with fakes. No row has passed a live test on staging yet.

| Capability | Status | Acceptance test | Still open |
| --- | --- | --- | --- |
| Private chat, queue and stop | Tested | `telegram-restarts` | Live restart |
| Reminders, recurring jobs and delivery | Tested | `deliveries`, `telegram` | |
| Action approval | Tested | `approvals`, `mcp` | |
| Backup and restore | Tested | `backup` | |
| Model fallback, usage and cost limits | Tested | `model`, `status` | |
| Diagnostics and behavior tests | Partial | `status`, `staging-check` | Trace export ([#47](https://github.com/hyperlapse122/think-agent/issues/47)) |
| Delegated agents and sustained work | Tested | `delegate` | |
| Monitoring and event-driven work | Partial | `monitors`, `events` | Mail and calendar ([#46](https://github.com/hyperlapse122/think-agent/issues/46)) |
| Transcript search | Tested | `transcript` | |
| Separate conversations | Missing | | [#39](https://github.com/hyperlapse122/think-agent/issues/39) |
| Memory, skills and learning | Partial | `scoped-memory`, `skills` | Learning rests on instructions to the model, without a live evaluation ([#40](https://github.com/hyperlapse122/think-agent/issues/40)) |
| MCP servers | Tested | `mcp` | Skill bundles ([#43](https://github.com/hyperlapse122/think-agent/issues/43)) |
| Voice, images and PDFs | Partial | `owner-media` | Longer audio ([#49](https://github.com/hyperlapse122/think-agent/issues/49)) |
| Checkpoints | Tested | `checkpoints` | |
| Terminal and builds | Missing | | [#44](https://github.com/hyperlapse122/think-agent/issues/44) |
| Web research | Tested | `telegram` | |
| Interactive browser | Missing | | [#45](https://github.com/hyperlapse122/think-agent/issues/45) |
| Second channel and pairing | Missing | | [#48](https://github.com/hyperlapse122/think-agent/issues/48) |
| Second client or API | Missing | | [#50](https://github.com/hyperlapse122/think-agent/issues/50) |
| Desktop, camera and location | Missing, later | | [#51](https://github.com/hyperlapse122/think-agent/issues/51) |

## Out of scope

| Capability | Reason |
| --- | --- |
| Local models | They need a host outside Cloudflare |
| Credential pools | One owner uses one account for each provider |
| Several users or profiles in one agent | The product serves one owner |
| Themes, pets and research-scale batch runs | They add nothing to what the agent can do |
| Data import from Hermes Agent or OpenClaw | The owner starts fresh |
