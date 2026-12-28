const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { DEFAULT_BRIDGE_PORT } = require("./bridge");
const pkg = require("../package.json");

const PROTOCOL_VERSION = "2024-11-05";

const TOOLS = Object.freeze([
  {
    name: "opensky_status",
    description:
      "Get Opensky bridge health, active provider, safety-gate state, and speed mode.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "opensky_screenshot",
    description:
      "Capture the current desktop screenshot from Opensky as a base64 JPEG image.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "opensky_run_task",
    description:
      "Run a natural-language desktop task or local fast-path command via Opensky.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Natural-language task or command to execute.",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "opensky_execute_steps",
    description:
      "Validate and execute structured Opensky desktop steps on the 0..1000 grid.",
    inputSchema: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          description: "Ordered list of Opensky desktop action steps.",
          items: { type: "object" },
        },
      },
      required: ["steps"],
      additionalProperties: false,
    },
  },
  {
    name: "opensky_annotate",
    description:
      "Draw or clear a click-through overlay annotation (box, arrow, ring, callout, clear) on the 0..1000 grid.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["box", "arrow", "ring", "callout", "clear"],
        },
        x: { type: "number" },
        y: { type: "number" },
        w: { type: "number" },
        h: { type: "number" },
        fromX: { type: "number" },
        fromY: { type: "number" },
        radius: { type: "number" },
        text: { type: "string" },
        color: { type: "string" },
        durationMs: { type: "number" },
      },
      required: ["kind"],
      additionalProperties: false,
    },
  },
  {
    name: "opensky_stop",
    description:
      "Immediately trip Opensky's hard safety-gate kill switch and stop active automation.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
]);

function candidateTokenPaths({
  tokenPath,
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
} = {}) {
  const candidates = [];
  if (tokenPath) candidates.push(tokenPath);
  if (env.OPENSKY_USER_DATA) {
    candidates.push(path.join(env.OPENSKY_USER_DATA, "bridge-token"));
  }
  const appNames = ["opensky", "Opensky"];
  if (platform === "darwin") {
    for (const name of appNames) {
      candidates.push(
        path.join(
          homeDir,
          "Library",
          "Application Support",
          name,
          "bridge-token",
        ),
      );
    }
  } else if (platform === "win32") {
    const appData = env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    for (const name of appNames) {
      candidates.push(path.join(appData, name, "bridge-token"));
    }
  } else {
    const configHome = env.XDG_CONFIG_HOME || path.join(homeDir, ".config");
    for (const name of appNames) {
      candidates.push(path.join(configHome, name, "bridge-token"));
    }
  }
  return candidates;
}

function discoverToken(options = {}) {
  const env = options.env ?? process.env;
  if (
    typeof env.OPENSKY_BRIDGE_TOKEN === "string" &&
    env.OPENSKY_BRIDGE_TOKEN.trim()
  ) {
    return env.OPENSKY_BRIDGE_TOKEN.trim();
  }
  for (const file of candidateTokenPaths(options)) {
    try {
      const token = fs.readFileSync(file, "utf8").trim();
      if (token) return token;
    } catch {
      // Try next standard userData path.
    }
  }
  return "";
}

function createBridgeClient(options = {}) {
  const env = options.env ?? process.env;
  const request = options.request ?? fetch;
  const port =
    options.port ??
    (env.OPENSKY_BRIDGE_PORT
      ? Number(env.OPENSKY_BRIDGE_PORT)
      : DEFAULT_BRIDGE_PORT);
  const baseUrl = `http://127.0.0.1:${port}`;
  const getToken = () =>
    options.token || discoverToken({ tokenPath: options.tokenPath, env });

  async function call(method, pathname, body) {
    const token = getToken();
    const res = await request(baseUrl + pathname, {
      method,
      redirect: "error",
      headers: {
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = Error(data?.error || `Bridge error (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  return {
    health: () => call("GET", "/v1/health"),
    screenshot: () => call("GET", "/v1/screenshot"),
    runTask: (prompt) => call("POST", "/v1/task", { prompt }),
    executeSteps: (steps) => call("POST", "/v1/steps", { steps }),
    annotate: (annotation) => call("POST", "/v1/annotate", annotation),
    stop: () => call("POST", "/v1/stop", {}),
  };
}

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/**
 * Create an MCP JSON-RPC 2.0 server backed by an Opensky HTTP bridge client.
 */
function createMcpServer({ client } = {}) {
  const bridgeClient = client ?? createBridgeClient();

  async function callTool(name, args = {}) {
    switch (name) {
      case "opensky_status": {
        const data = await bridgeClient.health();
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      }
      case "opensky_screenshot": {
        const data = await bridgeClient.screenshot();
        const raw = typeof data.image === "string" ? data.image : "";
        const base64 = raw.includes(",") ? raw.split(",")[1] : raw;
        return {
          content: [
            {
              type: "image",
              data: base64,
              mimeType: data.mimeType || "image/jpeg",
            },
            {
              type: "text",
              text: JSON.stringify({
                width: data.width,
                height: data.height,
                mimeType: data.mimeType || "image/jpeg",
              }),
            },
          ],
        };
      }
      case "opensky_run_task": {
        const data = await bridgeClient.runTask(args.prompt);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      }
      case "opensky_execute_steps": {
        const data = await bridgeClient.executeSteps(args.steps);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      }
      case "opensky_annotate": {
        const data = await bridgeClient.annotate(args);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      }
      case "opensky_stop": {
        const data = await bridgeClient.stop();
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      }
      default:
        return null;
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return jsonRpcError(null, -32600, "Invalid Request");
    }
    const { id, method, params } = msg;
    const isNotification =
      id === undefined ||
      id === null ||
      method === "notifications/initialized" ||
      (typeof method === "string" && method.startsWith("notifications/"));

    if (typeof method !== "string") {
      return isNotification
        ? null
        : jsonRpcError(id, -32600, "Invalid Request");
    }

    if (
      method === "notifications/initialized" ||
      method.startsWith("notifications/")
    ) {
      return null;
    }

    if (method === "initialize") {
      return jsonRpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: {
          name: "opensky-mcp",
          version: pkg.version || "0.9.19",
        },
      });
    }

    if (method === "ping") {
      return jsonRpcResult(id, {});
    }

    if (method === "tools/list") {
      return jsonRpcResult(id, { tools: TOOLS });
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      if (
        typeof toolName !== "string" ||
        !TOOLS.some((t) => t.name === toolName)
      ) {
        return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
      }
      try {
        const result = await callTool(toolName, params?.arguments ?? {});
        return jsonRpcResult(id, result);
      } catch (err) {
        return jsonRpcResult(id, {
          content: [{ type: "text", text: err?.message || "Tool call failed" }],
          isError: true,
        });
      }
    }

    if (isNotification) return null;
    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  return { handleMessage, tools: TOOLS };
}

function startStdioServer({
  stdin = process.stdin,
  stdout = process.stdout,
  client,
} = {}) {
  const server = createMcpServer({ client });
  const rl = readline.createInterface({ input: stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let reply;
    try {
      const msg = JSON.parse(trimmed);
      reply = await server.handleMessage(msg);
    } catch {
      reply = jsonRpcError(null, -32700, "Parse error");
    }
    if (reply !== null) {
      stdout.write(JSON.stringify(reply) + "\n");
    }
  });
  return { rl, server };
}

if (require.main === module) {
  startStdioServer();
}

module.exports = {
  TOOLS,
  PROTOCOL_VERSION,
  discoverToken,
  createBridgeClient,
  createMcpServer,
  startStdioServer,
};
