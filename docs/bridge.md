# Local HTTP & MCP Bridge

When Opensky runs, it starts a loopback-only HTTP bridge on `http://127.0.0.1:38417` (override port with `OPENSKY_BRIDGE_PORT` or `config.bridgePort`; disable with `OPENSKY_BRIDGE=0` or `config.bridge: false`).

## Authentication & Token Location

Every HTTP request requires `Authorization: Bearer <token>`. If `OPENSKY_BRIDGE_TOKEN` is set in the environment, the bridge uses it; otherwise it creates and reads a 32-byte hex token (`0600`) at `<userData>/bridge-token`:

- **Linux:** `$XDG_CONFIG_HOME/opensky/bridge-token` (default `~/.config/opensky/bridge-token`)
- **macOS:** `~/Library/Application Support/opensky/bridge-token`
- **Windows:** `%APPDATA%\opensky\bridge-token`

If `OPENSKY_USER_DATA` is set, the MCP client also checks `$OPENSKY_USER_DATA/bridge-token`.

## HTTP Endpoints

- `GET /v1/health` — bridge status, version, active provider, safety-gate state (`paused`, `killed`), speed mode, and `bridgePort`.
- `GET /v1/screenshot` — current desktop screenshot (`image` data URL, `width`, `height`, `mimeType`).
- `POST /v1/task` — run a natural-language task or fast-path command (`{ "prompt": "..." }`).
- `POST /v1/steps` — validate and execute structured desktop steps on the `0..1000` grid (`{ "steps": [...] }`).
- `POST /v1/annotate` — draw or clear a click-through overlay annotation (`kind`: `box`, `arrow`, `ring`, `callout`, or `clear`).
- `POST /v1/stop` — trip the safety-gate kill switch and stop active automation (`{}`).

## MCP Client Setup

Run the stdio MCP bridge (`npm run mcp`, passing `--silent` so npm output does not mix with JSON-RPC on stdout):

<!-- prettier-ignore -->
```json
{ "mcpServers": {
  "opensky": { "command": "npm", "args": ["run", "--silent", "mcp"], "cwd": "/path/to/opensky" }
} }
```
