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
  {
    name: "opensky_list_agents",
    description:
      "List all registered agents, the active GUI lease, and the wait queue.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "opensky_acquire_lease",
    description:
      "Acquire or extend the exclusive GUI control lease for this agent.",
    inputSchema: {
      type: "object",
      properties: {
        agentId: {
          type: "string",
          description:
            "Optional agent ID to acquire for (defaults to this MCP agent).",
        },
        ttlMs: {
          type: "number",
          description:
            "Lease time-to-live in milliseconds before auto-expiry (default 30000).",
        },
        waitMs: {
          type: "number",
          description:
            "Maximum wait time in milliseconds if another agent holds the lease (default 15000).",
        },
        priority: {
          type: "number",
          description: "Optional queue priority override.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "opensky_release_lease",
    description: "Release the exclusive GUI control lease held by this agent.",
    inputSchema: {
      type: "object",
      properties: {
        agentId: {
          type: "string",
          description:
            "Optional agent ID to release (defaults to this MCP agent).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "opensky_swarm_plan",
    description:
      "Create a coordinated multi-agent task plan for a goal, with automatic dependency wiring and role-based assignment.",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "Overall goal description." },
        subtasks: {
          type: "array",
          description: "Optional explicit list of subtasks with dependencies.",
          items: { type: "object" },
        },
        autoAssign: {
          type: "boolean",
          description:
            "Automatically assign subtasks to matching registered agents (default true).",
        },
      },
      required: ["goal"],
      additionalProperties: false,
    },
  },
  {
    name: "opensky_swarm_tasks",
    description:
      "List swarm tasks and goal summaries, optionally filtered by goalId, assignee, role, or status.",
    inputSchema: {
      type: "object",
      properties: {
        goalId: { type: "string" },
        assignee: { type: "string" },
        role: { type: "string" },
        status: {
          type: "string",
          enum: [
            "pending",
            "ready",
            "in_progress",
            "done",
            "failed",
            "cancelled",
          ],
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "opensky_swarm_claim",
    description: "Atomically claim a ready swarm task for execution.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID to claim." },
        agentId: {
          type: "string",
          description:
            "Optional agent ID claiming the task (defaults to this MCP agent).",
        },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "opensky_swarm_complete",
    description:
      "Mark an in-progress swarm task done, unlock dependent tasks, and optionally post a handoff message.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID to complete." },
        agentId: {
          type: "string",
          description:
            "Optional agent ID completing the task (defaults to this MCP agent).",
        },
        result: { description: "Optional structured task result." },
        artifacts: {
          type: "array",
          description: "Optional list of produced artifacts.",
        },
        nextMessage: {
          description:
            "Optional handoff message string or { to, channel, text, data } object.",
        },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "opensky_send_message",
    description: "Post a direct or broadcast message to the swarm message bus.",
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description:
            "Target agent ID or name; omit or '*' to broadcast to all agents.",
        },
        channel: { type: "string", description: "Message channel name." },
        text: { type: "string", description: "Message text." },
        data: { description: "Optional structured JSON payload." },
        replyTo: {
          type: "number",
          description: "Optional sequence number of message being replied to.",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "opensky_read_messages",
    description:
      "Read messages from the swarm message bus filtered by recipient, cursor seq, channel, or limit.",
    inputSchema: {
      type: "object",
      properties: {
        for: {
          type: "string",
          description:
            "Recipient agent ID or name (returns broadcasts and direct messages to that agent).",
        },
        since: {
          type: "number",
          description: "Only return messages with seq > since.",
        },
        channel: { type: "string" },
        limit: { type: "number" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "opensky_get_state",
    description:
      "Read a single shared blackboard key or the entire blackboard state.",
    inputSchema: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "Optional state key; omit to return all keys.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "opensky_set_state",
    description:
      "Write a value to the shared swarm blackboard with optional optimistic concurrency check (expectedVersion).",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Blackboard key." },
        value: { description: "JSON value to store." },
        expectedVersion: {
          type: "number",
          description:
            "Optional expected current version (0 for new key) for optimistic locking.",
        },
      },
      required: ["key", "value"],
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

  const agentName =
    typeof (options.agentName ?? env.OPENSKY_AGENT_NAME) === "string" &&
    (options.agentName ?? env.OPENSKY_AGENT_NAME).trim()
      ? (options.agentName ?? env.OPENSKY_AGENT_NAME).trim()
      : "mcp-agent";
  const agentRole =
    typeof (options.agentRole ?? env.OPENSKY_AGENT_ROLE) === "string"
      ? (options.agentRole ?? env.OPENSKY_AGENT_ROLE).trim()
      : "";
  const rawCapabilities =
    options.agentCapabilities ?? env.OPENSKY_AGENT_CAPABILITIES;
  const agentCapabilities =
    typeof rawCapabilities === "string"
      ? rawCapabilities
          .split(",")
          .map((cap) => cap.trim())
          .filter(Boolean)
      : Array.isArray(rawCapabilities)
        ? rawCapabilities
        : undefined;
  const agentColor =
    typeof (options.agentColor ?? env.OPENSKY_AGENT_COLOR) === "string" &&
    (options.agentColor ?? env.OPENSKY_AGENT_COLOR).trim()
      ? (options.agentColor ?? env.OPENSKY_AGENT_COLOR).trim()
      : undefined;
  const rawPriority =
    options.agentPriority ??
    (env.OPENSKY_AGENT_PRIORITY !== undefined &&
    env.OPENSKY_AGENT_PRIORITY !== ""
      ? Number(env.OPENSKY_AGENT_PRIORITY)
      : undefined);
  const agentPriority = Number.isFinite(rawPriority) ? rawPriority : undefined;

  let currentAgentId =
    typeof (options.agentId ?? env.OPENSKY_AGENT_ID) === "string" &&
    (options.agentId ?? env.OPENSKY_AGENT_ID).trim()
      ? (options.agentId ?? env.OPENSKY_AGENT_ID).trim()
      : null;
  let registered = false;
  let registeringPromise = null;

  async function call(method, pathname, body) {
    const token = getToken();
    const res = await request(baseUrl + pathname, {
      method,
      redirect: "error",
      headers: {
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...(currentAgentId ? { "X-Opensky-Agent": currentAgentId } : {}),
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

  async function register(overrides = {}) {
    if (registeringPromise) return registeringPromise;
    registeringPromise = (async () => {
      const payload = {
        name: overrides.name ?? agentName,
        role: overrides.role ?? agentRole,
        ...((overrides.capabilities ?? agentCapabilities)?.length
          ? { capabilities: overrides.capabilities ?? agentCapabilities }
          : {}),
        ...((overrides.color ?? agentColor)
          ? { color: overrides.color ?? agentColor }
          : {}),
        ...((overrides.priority ?? agentPriority !== undefined)
          ? { priority: overrides.priority ?? agentPriority }
          : {}),
        ...((overrides.agentId ?? currentAgentId)
          ? { agentId: overrides.agentId ?? currentAgentId }
          : {}),
      };
      const data = await call("POST", "/v1/agents/register", payload);
      currentAgentId = data.agentId || data.agent?.agentId || currentAgentId;
      registered = true;
      return data;
    })();
    try {
      return await registeringPromise;
    } finally {
      registeringPromise = null;
    }
  }

  async function ensureRegistered() {
    if (registered && currentAgentId) return currentAgentId;
    const data = await register();
    return data.agentId || data.agent?.agentId || currentAgentId;
  }

  async function unregister(id = currentAgentId) {
    const target = typeof id === "string" && id.trim() ? id.trim() : null;
    if (!target) return { ok: true, removed: false };
    registered = false;
    return call("DELETE", `/v1/agents/${encodeURIComponent(target)}`);
  }

  return {
    get agentId() {
      return currentAgentId;
    },
    health: () => call("GET", "/v1/health"),
    screenshot: () => call("GET", "/v1/screenshot"),
    runTask: (prompt) => call("POST", "/v1/task", { prompt }),
    executeSteps: (steps) => call("POST", "/v1/steps", { steps }),
    annotate: (annotation) => call("POST", "/v1/annotate", annotation),
    stop: () => call("POST", "/v1/stop", {}),
    register,
    ensureRegistered,
    unregister,
    heartbeat: (id = currentAgentId) =>
      call("POST", `/v1/agents/${encodeURIComponent(id)}/heartbeat`, {}),
    listAgents: () => call("GET", "/v1/agents"),
    acquireLease: async (opts = {}) => {
      const targetId = opts.agentId || (await ensureRegistered());
      return call("POST", "/v1/lease/acquire", {
        agentId: targetId,
        ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
        ...(opts.waitMs !== undefined ? { waitMs: opts.waitMs } : {}),
        ...(opts.priority !== undefined ? { priority: opts.priority } : {}),
      });
    },
    releaseLease: async (opts = {}) => {
      const targetId = opts.agentId || (await ensureRegistered());
      return call("POST", "/v1/lease/release", { agentId: targetId });
    },
    swarmPlan: (opts = {}) => call("POST", "/v1/swarm/plan", opts),
    swarmTasks: (filters = {}) => {
      const params = new URLSearchParams();
      if (filters.goalId) params.set("goalId", filters.goalId);
      if (filters.assignee) params.set("assignee", filters.assignee);
      if (filters.role) params.set("role", filters.role);
      if (filters.status) params.set("status", filters.status);
      const qs = params.toString();
      return call("GET", `/v1/swarm/tasks${qs ? `?${qs}` : ""}`);
    },
    swarmClaim: async (opts = {}) => {
      const targetId = opts.agentId || (await ensureRegistered());
      return call(
        "POST",
        `/v1/swarm/tasks/${encodeURIComponent(opts.taskId ?? "")}/claim`,
        { agentId: targetId },
      );
    },
    swarmComplete: async (opts = {}) => {
      const targetId = opts.agentId || (await ensureRegistered());
      return call(
        "POST",
        `/v1/swarm/tasks/${encodeURIComponent(opts.taskId ?? "")}/complete`,
        {
          agentId: targetId,
          ...(opts.result !== undefined ? { result: opts.result } : {}),
          ...(opts.artifacts !== undefined
            ? { artifacts: opts.artifacts }
            : {}),
          ...(opts.nextMessage !== undefined
            ? { nextMessage: opts.nextMessage }
            : {}),
        },
      );
    },
    swarmFail: async (opts = {}) => {
      const targetId = opts.agentId || (await ensureRegistered());
      return call(
        "POST",
        `/v1/swarm/tasks/${encodeURIComponent(opts.taskId ?? "")}/fail`,
        {
          agentId: targetId,
          ...(opts.error !== undefined ? { error: opts.error } : {}),
        },
      );
    },
    sendMessage: (opts = {}) => call("POST", "/v1/messages", opts),
    readMessages: (filters = {}) => {
      const params = new URLSearchParams();
      if (filters.for) params.set("for", filters.for);
      if (filters.since !== undefined)
        params.set("since", String(filters.since));
      if (filters.channel) params.set("channel", filters.channel);
      if (filters.limit !== undefined)
        params.set("limit", String(filters.limit));
      const qs = params.toString();
      return call("GET", `/v1/messages${qs ? `?${qs}` : ""}`);
    },
    getState: (key) => {
      const qs = key ? `?key=${encodeURIComponent(key)}` : "";
      return call("GET", `/v1/state${qs}`);
    },
    setState: (opts = {}) =>
      call("POST", "/v1/state", {
        key: opts.key,
        value: opts.value,
        ...(opts.expectedVersion !== undefined
          ? { expectedVersion: opts.expectedVersion }
          : {}),
        ...(opts.updatedBy !== undefined ? { updatedBy: opts.updatedBy } : {}),
      }),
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
      case "opensky_list_agents": {
        const data = await bridgeClient.listAgents();
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      }
      case "opensky_acquire_lease": {
        const data = await bridgeClient.acquireLease(args);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      }
      case "opensky_release_lease": {
        const data = await bridgeClient.releaseLease(args);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      }
      case "opensky_swarm_plan": {
        const data = await bridgeClient.swarmPlan(args);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      }
      case "opensky_swarm_tasks": {
        const data = await bridgeClient.swarmTasks(args);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      }
      case "opensky_swarm_claim": {
        const data = await bridgeClient.swarmClaim(args);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      }
      case "opensky_swarm_complete": {
        const data = await bridgeClient.swarmComplete(args);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      }
      case "opensky_send_message": {
        const data = await bridgeClient.sendMessage(args);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      }
      case "opensky_read_messages": {
        const data = await bridgeClient.readMessages(args);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      }
      case "opensky_get_state": {
        const data = await bridgeClient.getState(args.key);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      }
      case "opensky_set_state": {
        const data = await bridgeClient.setState(args);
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
  env = process.env,
  exitOnSignal = require.main === module,
} = {}) {
  const bridgeClient = client ?? createBridgeClient({ env });
  const server = createMcpServer({ client: bridgeClient });
  const ready = bridgeClient.register
    ? bridgeClient.register().catch(() => null)
    : Promise.resolve(null);

  const rl = readline.createInterface({ input: stdin, crlfDelay: Infinity });
  let lineQueue = Promise.resolve();
  let closed = false;
  let shutdownPromise = null;

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    lineQueue = lineQueue.then(async () => {
      let reply;
      try {
        const msg = JSON.parse(trimmed);
        if (msg?.method === "tools/call") {
          await ready;
        }
        reply = await server.handleMessage(msg);
      } catch {
        reply = jsonRpcError(null, -32700, "Parse error");
      }
      if (reply !== null) {
        stdout.write(JSON.stringify(reply) + "\n");
      }
    });
  });

  function shutdown({ exit = false } = {}) {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      process.removeListener("SIGINT", onSigInt);
      process.removeListener("SIGTERM", onSigTerm);
      if (!closed) {
        closed = true;
        rl.close();
      }
      await ready.catch(() => {});
      await lineQueue.catch(() => {});
      if (bridgeClient.agentId && bridgeClient.unregister) {
        await bridgeClient.unregister().catch(() => {});
      }
      if (exit) process.exit(0);
    })();
    return shutdownPromise;
  }

  const onSigInt = () => {
    shutdown({ exit: exitOnSignal });
  };
  const onSigTerm = () => {
    shutdown({ exit: exitOnSignal });
  };

  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);
  rl.on("close", () => {
    closed = true;
    shutdown({ exit: false });
  });

  return { rl, server, client: bridgeClient, ready, shutdown };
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
