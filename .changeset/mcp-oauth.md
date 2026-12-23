---
"@h82/agent": minor
---

Connect MCP servers that need an OAuth sign-in, such as GitLab: `/mcp add gitlab https://gitlab.com/api/v4/mcp`. The agent uses a client that you registered (the new `MCP_OAUTH_CLIENTS` secret), else a Client ID Metadata Document, else dynamic registration, and calls itself `Think Agent`. A server's skills can be reviewed and turned on with `/mcp skills`, `/mcp use` and `/mcp drop`. Set `PUBLIC_HOSTNAME` to reach the Worker at your own domain; the `workers.dev` address stays on.
