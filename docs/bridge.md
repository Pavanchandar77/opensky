# Local HTTP & MCP Bridge

When Opensky runs, it starts a loopback-only HTTP bridge on `http://127.0.0.1:38417` (override port with `OPENSKY_BRIDGE_PORT` or `config.bridgePort`; disable with `OPENSKY_BRIDGE=0` or `config.bridge: false`).

## Authentication & Token Location

Every HTTP request requires `Authorization: Bearer <token>`. If `OPENSKY_BRIDGE_TOKEN` is set in the environment, the bridge uses it; otherwise it creates and reads a 32-byte hex token (`0600`) at `<userData>/bridge-token`:

- **Linux:** `$XDG_CONFIG_HOME/opensky/bridge-token` (default `~/.config/opensky/bridge-token`)
- **macOS:** `~/Library/Application Support/opensky/bridge-token`
- **Windows:** `%APPDATA%\opensky\bridge-token`

If `OPENSKY_USER_DATA` is set, the MCP client also checks `$OPENSKY_USER_DATA/bridge-token`.

## HTTP Endpoints

### Core & Observation

- `GET /v1/health` — bridge status, version, active provider, safety-gate state (`paused`, `killed`), speed mode, `bridgePort`, `registeredAgents`, `activeLease`, and `queueDepth`.
- `GET /v1/screenshot` — current desktop screenshot (`image` data URL, `width`, `height`, `mimeType`). Can run concurrently from any registered agent.
- `POST /v1/annotate` — draw or clear a click-through overlay annotation (`kind`: `box`, `arrow`, `ring`, `callout`, or `clear`). Can run concurrently from any registered agent. When called by a registered agent (`X-Opensky-Agent` header or `agentId`), omits of `text` default to the agent's `name` and omitted `color` defaults to the agent's assigned palette color.
- `POST /v1/stop` — trip the safety-gate kill switch, stop active automation, revoke any active GUI lease, and drain all queued bots (`{}`).

### Multi-Agent Registry & GUI Lease Queue

- `POST /v1/agents/register` — register or refresh an agent (`{ name, role, color, priority, agentId }`). Assigns a unique `agentId`, a distinct default palette color if omitted, `registeredAt`, and `lastSeenAt`. Re-registering the same `name` or `agentId` updates `lastSeenAt` without creating duplicates.
- `GET /v1/agents` — list `{ agents, activeLease, queueDepth, queue }`.
- `DELETE /v1/agents/:id` — unregister an agent, release its GUI lease if held, and reject any queued waiters for that agent.
- `POST /v1/agents/:id/heartbeat` — update `lastSeenAt` for a registered agent.
- `POST /v1/lease/acquire` — acquire or extend the exclusive GUI control lease (`{ agentId, ttlMs = 30000, waitMs = 15000, priority }`). Queues in priority order (FIFO within the same priority) up to `waitMs`. Returns `423 Locked` with `{ holder, queueDepth }` on timeout. Auto-expires after `ttlMs` so a crashed bot cannot deadlock the desktop.
- `POST /v1/lease/release` — release the agent's active GUI lease (`{ agentId }`) and immediately wake the next queued bot.

### Serialized GUI Control

- `POST /v1/task` — run a natural-language task or fast-path command (`{ "prompt": "..." }`).
- `POST /v1/steps` — validate and execute structured desktop steps on the `0..1000` grid (`{ "steps": [...] }`).

Both `/v1/task` and `/v1/steps` read `agentId` from the `X-Opensky-Agent` header or request body (falling back to a transient `"anonymous"` turn if omitted). If the agent already holds an explicit lease, that lease is reused and kept; otherwise a transient turn is queued and released automatically when the request finishes.

### Human Always Wins

`POST /v1/stop`, double-`Esc`, or physical mouse takeover on Opensky's safety gate immediately revokes the active GUI lease and drains all queued bots with a `409` `"Paused — you took over..."` or `"Stopped"` error.

## MCP Client Setup

Run the stdio MCP bridge (`npm run mcp`, passing `--silent` so npm output does not mix with JSON-RPC on stdout). Each MCP client auto-registers on startup using `OPENSKY_AGENT_NAME` (default `"mcp-agent"`) and `OPENSKY_AGENT_ROLE`, sends `X-Opensky-Agent: <agentId>` on every HTTP call, and unregisters on exit (`SIGINT`, `SIGTERM`, or `stdin` close).

Available MCP tools: `opensky_status`, `opensky_screenshot`, `opensky_run_task`, `opensky_execute_steps`, `opensky_annotate`, `opensky_stop`, `opensky_list_agents`, `opensky_acquire_lease`, and `opensky_release_lease`.

### Connecting Multiple Bots

Give each bot its own `OPENSKY_AGENT_NAME` (and optional `OPENSKY_AGENT_ROLE` / `OPENSKY_AGENT_PRIORITY`) so they get distinct overlay colors and coordinate through the lease queue:

<!-- prettier-ignore -->
```json
{ "mcpServers": {
  "opensky-chief": {
    "command": "npm",
    "args": ["run", "--silent", "mcp"],
    "cwd": "/path/to/opensky",
    "env": {
      "OPENSKY_AGENT_NAME": "Chief",
      "OPENSKY_AGENT_ROLE": "coordinator",
      "OPENSKY_AGENT_PRIORITY": "10"
    }
  },
  "opensky-architect": {
    "command": "npm",
    "args": ["run", "--silent", "mcp"],
    "cwd": "/path/to/opensky",
    "env": {
      "OPENSKY_AGENT_NAME": "Architect",
      "OPENSKY_AGENT_ROLE": "coding",
      "OPENSKY_AGENT_PRIORITY": "5"
    }
  }
} }
```
