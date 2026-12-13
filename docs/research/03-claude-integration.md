# Research: How to connect data to Claude (as of 2026-12-13)

_Opus 5.5 research agent, from current docs on claude.com/docs, modelcontextprotocol.io, Cloudflare and Vercel._

## Answer
Use a **remote MCP server** that users add as a connector. A plugin can wrap it later for distribution, but it can't replace it.

| Mechanism | Devices | Plans | Auth for each user's Garmin/TP account | Fit |
|---|---|---|---|---|
| Remote MCP server as a custom connector (added by URL) | Web, Desktop, iOS/Android, Cowork; Claude Code too | Free (1 custom connector), Pro, Max, Ultra, Team, Enterprise | OAuth 2.x with DCR or CIMD. The server does its own OAuth to Garmin/TP | **Core piece** |
| Same server listed in the Connectors Directory | Same | Paid plans can submit; any plan can install | Same | Later |
| Desktop extension (.mcpb) | Desktop only, local | Desktop users | Credentials stay on the user's machine | Poor |
| Plugin (skills + `.mcp.json` + commands) | claude.ai chat, Cowork, Claude Code | Free and up can install | None of its own; points at the server | Good wrapper |
| Agent Skill | Everywhere | All plans | No credentials allowed | Companion for coaching instructions |
| MCP Apps (interactive UI) | Web, Desktop, mobile | — | Uses the connector's auth | Optional, for charts |

## Connector requirements
- **Transport:** Streamable HTTP.
- **Auth specs:** MCP auth 2025-03-26, 2025-06-18 and 2025-11-25. The 2026-07-28 stateless spec is still rolling out.
- **What your server must do:**
  - Return a `401` with `WWW-Authenticate` pointing to RFC 9728 protected resource metadata. The `resource` field must equal the server URL exactly.
  - Claude only uses the first entry in `authorization_servers`.
  - Support PKCE with S256.
  - Register the redirect `https://claude.ai/api/mcp/auth_callback`, plus loopback redirects on any port for Claude Code.
- **Timeouts:** OAuth endpoints get 10 seconds (30 for refresh). Tool calls time out after 240 seconds.
- **Registration:** prefer CIMD over DCR for a high-traffic public listing.
- **Result size:** about 150k characters on claude.ai; 25k tokens in Claude Code.
- **Not supported:** sampling and resource subscriptions.

## Connecting through to Garmin/TP
- The MCP server is the authorization server Claude talks to, and separately an OAuth client of Garmin/TP.
- It keeps the upstream tokens and issues Claude its own tokens. It must never pass through the token it received from Claude.
- A proxy with a static upstream client ID must get user consent for each dynamically registered client.

## Directory
- Submit at claude.ai/directory/manage. Every submission gets an automatic scan and a Community listing; Anthropic may escalate it to Verified review.
- Every tool needs a `title` and `readOnlyHint`/`destructiveHint`. Read and write must be separate tools. Public docs are required.
- **Key rule:** "Your server must call your own first-party APIs, or APIs you legitimately proxy."

## Hosting
- **Cloudflare Workers:**
  - `workers-oauth-provider` handles both sides: it issues tokens to Claude and its `beginUpstream()`/`finishUpstream()` handle the Garmin/TP sign-in.
  - Tokens are stored in KV and per-user data (`props`) is encrypted. CIMD is a flag.
  - `McpAgent` is deprecated in favour of the stateless `createMcpHandler`, with state in DO, D1, KV or R2.
- **Vercel:** `mcp-handler` with `withMcpAuth`, plus your own authorization server (Clerk, Stytch, WorkOS, etc.).
- **Token best practice:**
  - Encrypt upstream refresh tokens at rest, with the key in platform secrets.
  - Use short-lived access tokens for Claude, rotate refresh tokens, and never log tokens.
  - Return `invalid_grant` when a refresh token is revoked.

## Not verified
- Whether there's a cap on the number of tools.
- Whether connectors can be added from the mobile apps themselves (they can be used there).
- Whether Garmin's Personal API terms allow use by a third-party server.
- Vercel `mcp-handler` support for the 2026-07-28 spec.
- Directory review times.

## Sources
- https://claude.com/docs/connectors/building.md
- https://claude.com/docs/connectors/building/authentication.md
- https://claude.com/docs/connectors/custom/add-unlisted.md
- https://claude.com/docs/connectors/getting-started#where-connectors-work
- https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization
- https://claude.com/docs/directory/publish.md
- https://claude.com/docs/connectors/building/review-criteria.md
- https://claude.com/docs/plugins/platform-support.md
- https://claude.com/docs/connectors/building/mcp-apps/getting-started.md
- https://developers.cloudflare.com/agents/model-context-protocol/authorization/
- https://developers.cloudflare.com/agents/model-context-protocol/protocol/transport/
- https://vercel.com/docs/mcp/deploy-mcp-servers-to-vercel
