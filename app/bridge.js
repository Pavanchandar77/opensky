const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { validate } = require("./commands");
const { normalizeAnnotation } = require("./annotations");
const { createAgentHub, ANONYMOUS_AGENT_ID } = require("./agent-hub");

const DEFAULT_BRIDGE_PORT = 38417;
const MAX_BODY_BYTES = 256 * 1024;

/**
 * Load an existing bridge bearer token or persist a new 32-byte hex token
 * with 0600 permissions, preferring OPENSKY_BRIDGE_TOKEN when set.
 */
function loadOrCreateToken(tokenPath, env = process.env) {
  const fromEnv = env?.OPENSKY_BRIDGE_TOKEN;
  if (typeof fromEnv === "string" && fromEnv.trim()) {
    return fromEnv.trim();
  }
  if (!tokenPath || typeof tokenPath !== "string") {
    throw Error("Bridge token path is required.");
  }
  try {
    const existing = fs.readFileSync(tokenPath, "utf8").trim();
    if (existing) {
      fs.chmodSync(tokenPath, 0o600);
      return existing;
    }
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  const token = crypto.randomBytes(32).toString("hex");
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  fs.writeFileSync(tokenPath, token + "\n", { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(tokenPath, 0o600);
  return token;
}

function authorized(req, expectedToken) {
  const header = req.headers?.authorization;
  if (typeof header !== "string") return false;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return false;
  const provided = Buffer.from(match[1], "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      const error = Error("Request body too large.");
      error.statusCode = 413;
      req.resume();
      return reject(error);
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const error = Error("Request body too large.");
        error.statusCode = 413;
        req.destroy();
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          const error = Error("Expected a JSON object.");
          error.statusCode = 400;
          return reject(error);
        }
        resolve(parsed);
      } catch {
        const error = Error("Invalid JSON body.");
        error.statusCode = 400;
        reject(error);
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function isSafetyError(error, safetyGate) {
  if (!error || !safetyGate) return false;
  const state = safetyGate.state?.();
  if (state?.killed || state?.paused) return true;
  return /^(?:Killed|Paused)\b/.test(error.message || "");
}

function resolveAgentId(req, body) {
  const header = req.headers?.["x-opensky-agent"];
  if (typeof header === "string" && header.trim()) {
    return header.trim();
  }
  if (typeof body?.agentId === "string" && body.agentId.trim()) {
    return body.agentId.trim();
  }
  return "";
}

/**
 * Create a loopback-only authenticated HTTP bridge for local MCP/CLI agents.
 */
function createBridge(options = {}) {
  const {
    port: configuredPort,
    token: explicitToken,
    tokenPath,
    env = process.env,
    safetyGate,
    agentHub: providedHub,
    getHealth,
    getScreenshot,
    runTask,
    executeSteps,
    onAnnotate,
    onStop,
  } = options;

  const ownsHub = !providedHub;
  const agentHub = providedHub ?? createAgentHub();
  const unsubscribeGate = safetyGate?.subscribe?.(({ type, reason }) => {
    if (type === "kill") {
      agentHub.drain("Stopped");
    } else if (type === "pause") {
      agentHub.drain(reason || "Paused — you took over");
    }
  });

  const port =
    configuredPort ??
    (env?.OPENSKY_BRIDGE_PORT !== undefined
      ? Number(env.OPENSKY_BRIDGE_PORT)
      : DEFAULT_BRIDGE_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw Error("Invalid bridge port.");
  }

  const token = explicitToken || loadOrCreateToken(tokenPath, env);
  let actualPort = port;

  const assertGate = (res) => {
    if (!safetyGate) return true;
    try {
      safetyGate.assertAllowed();
      return true;
    } catch (err) {
      const gateState = safetyGate.state?.() ?? {};
      sendJson(res, 409, {
        ok: false,
        error: err.message,
        killed: !!gateState.killed,
        paused: !!gateState.paused,
      });
      return false;
    }
  };

  const server = http.createServer(async (req, res) => {
    if (!authorized(req, token)) {
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    }

    const rawUrl = req.url || "/";
    const [pathname, queryString = ""] = rawUrl.split("?");
    const method = (req.method || "GET").toUpperCase();
    const headerAgentId = resolveAgentId(req);
    if (headerAgentId) {
      agentHub.heartbeat(headerAgentId);
    }

    try {
      if (method === "GET" && pathname === "/v1/health") {
        const gate = safetyGate?.state?.() ?? {};
        const info = (await getHealth?.()) ?? {};
        const hubStatus = agentHub.list();
        return sendJson(res, 200, {
          ok: true,
          version: info.version ?? "",
          provider: info.provider ?? "",
          busy: !!info.busy,
          paused: info.paused ?? !!gate.paused,
          killed: info.killed ?? !!gate.killed,
          speed: info.speed ?? "",
          bridgePort: actualPort,
          registeredAgents: hubStatus.agents.length,
          activeLease: hubStatus.activeLease,
          queueDepth: hubStatus.queueDepth,
        });
      }

      if (method === "GET" && pathname === "/v1/agents") {
        const params = new URLSearchParams(queryString);
        const prune =
          params.get("prune") === "1" || params.get("prune") === "true";
        return sendJson(res, 200, {
          ok: true,
          ...agentHub.list({ prune }),
        });
      }

      if (method === "POST" && pathname === "/v1/agents/register") {
        const body = await readJsonBody(req);
        const agent = agentHub.register(body);
        return sendJson(res, 200, {
          ok: true,
          agent,
          agentId: agent.agentId,
        });
      }

      const heartbeatMatch = /^\/v1\/agents\/([^/]+)\/heartbeat$/.exec(
        pathname,
      );
      if (method === "POST" && heartbeatMatch) {
        await readJsonBody(req);
        const targetId = decodeURIComponent(heartbeatMatch[1]);
        const agent = agentHub.heartbeat(targetId);
        if (!agent) {
          return sendJson(res, 404, {
            ok: false,
            error: "Agent not found.",
          });
        }
        return sendJson(res, 200, { ok: true, agent });
      }

      const agentDeleteMatch = /^\/v1\/agents\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && agentDeleteMatch) {
        const targetId = decodeURIComponent(agentDeleteMatch[1]);
        const removed = agentHub.unregister(targetId);
        if (!removed) {
          return sendJson(res, 404, {
            ok: false,
            error: "Agent not found.",
          });
        }
        return sendJson(res, 200, {
          ok: true,
          agentId: targetId,
          removed: true,
        });
      }

      if (method === "POST" && pathname === "/v1/lease/acquire") {
        const body = await readJsonBody(req);
        if (!assertGate(res)) return;
        const agentId = resolveAgentId(req, body);
        if (!agentId) {
          return sendJson(res, 400, {
            ok: false,
            error: "agentId is required.",
          });
        }
        const result = await agentHub.acquireLease({
          agentId,
          ttlMs: body.ttlMs,
          waitMs: body.waitMs,
          priority: body.priority,
        });
        if (safetyGate?.isBlocked?.()) {
          if (!result.extended) {
            try {
              agentHub.releaseLease({
                agentId,
                leaseId: result.lease.leaseId,
              });
            } catch {
              // Ignore release races during safety shutdown.
            }
          }
          assertGate(res);
          return;
        }
        return sendJson(res, 200, {
          ok: true,
          lease: result.lease,
          extended: result.extended,
        });
      }

      if (method === "POST" && pathname === "/v1/lease/release") {
        const body = await readJsonBody(req);
        const agentId = resolveAgentId(req, body);
        if (!agentId) {
          return sendJson(res, 400, {
            ok: false,
            error: "agentId is required.",
          });
        }
        const result = agentHub.releaseLease({ agentId });
        return sendJson(res, 200, {
          ok: true,
          released: result.released,
          wokenAgentId: result.wokenAgentId ?? null,
        });
      }

      if (method === "GET" && pathname === "/v1/screenshot") {
        if (typeof getScreenshot !== "function") {
          return sendJson(res, 501, {
            ok: false,
            error: "Screenshot handler not configured.",
          });
        }
        const shot = await getScreenshot();
        return sendJson(res, 200, {
          ok: true,
          image: shot.image,
          width: shot.width,
          height: shot.height,
          mimeType: shot.mimeType || "image/jpeg",
        });
      }

      if (method === "POST" && pathname === "/v1/stop") {
        await readJsonBody(req);
        if (safetyGate?.pressEscape) {
          const now = Date.now();
          safetyGate.pressEscape(now);
          safetyGate.pressEscape(now);
        }
        agentHub.drain("Stopped");
        await onStop?.();
        return sendJson(res, 200, { ok: true, killed: true });
      }

      if (method === "POST" && pathname === "/v1/task") {
        const body = await readJsonBody(req);
        if (!assertGate(res)) return;
        const prompt =
          typeof body.prompt === "string" ? body.prompt.trim() : "";
        if (!prompt) {
          return sendJson(res, 400, {
            ok: false,
            error: "prompt must be a non-empty string.",
          });
        }
        if (typeof runTask !== "function") {
          return sendJson(res, 501, {
            ok: false,
            error: "Task handler not configured.",
          });
        }
        const agentId = resolveAgentId(req, body) || ANONYMOUS_AGENT_ID;
        const turn = await agentHub.acquireTurn({
          agentId,
          ttlMs: body.ttlMs,
          waitMs: body.waitMs,
          priority: body.priority,
        });
        try {
          if (!assertGate(res)) return;
          const result = await runTask(prompt);
          return sendJson(res, 200, { ok: true, result });
        } finally {
          turn.release();
        }
      }

      if (method === "POST" && pathname === "/v1/steps") {
        const body = await readJsonBody(req);
        if (!assertGate(res)) return;
        let validated;
        try {
          validated = validate(body.steps);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
        if (!assertGate(res)) return;
        if (typeof executeSteps !== "function") {
          return sendJson(res, 501, {
            ok: false,
            error: "Steps handler not configured.",
          });
        }
        const agentId = resolveAgentId(req, body) || ANONYMOUS_AGENT_ID;
        const turn = await agentHub.acquireTurn({
          agentId,
          ttlMs: body.ttlMs,
          waitMs: body.waitMs,
          priority: body.priority,
        });
        try {
          if (!assertGate(res)) return;
          const result = await executeSteps(validated);
          return sendJson(res, 200, { ok: true, result });
        } finally {
          turn.release();
        }
      }

      if (method === "POST" && pathname === "/v1/annotate") {
        const body = await readJsonBody(req);
        if (!assertGate(res)) return;
        const agentId = resolveAgentId(req, body);
        const agent = agentId ? agentHub.get(agentId) : null;
        if (agent) agentHub.heartbeat(agent.agentId);

        const input = { ...body };
        if (
          agent &&
          typeof input.kind === "string" &&
          input.kind.trim().toLowerCase() !== "clear"
        ) {
          if (
            input.text === undefined ||
            input.text === null ||
            input.text === ""
          ) {
            input.text = agent.name;
          }
          if (
            input.color === undefined ||
            input.color === null ||
            input.color === ""
          ) {
            input.color = agent.color;
          }
        }

        let normalized;
        try {
          normalized = normalizeAnnotation(input);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
        if (agent && normalized.kind !== "clear") {
          normalized = {
            ...normalized,
            agentId: agent.agentId,
            agentName: agent.name,
          };
        }
        if (!assertGate(res)) return;
        if (typeof onAnnotate !== "function") {
          return sendJson(res, 501, {
            ok: false,
            error: "Annotation handler not configured.",
          });
        }
        await onAnnotate(normalized);
        return sendJson(res, 200, { ok: true, annotation: normalized });
      }

      return sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      if (err?.statusCode === 423) {
        return sendJson(res, 423, {
          ok: false,
          error: err.message,
          holder: err.holder ?? null,
          queueDepth: err.queueDepth ?? 0,
        });
      }
      if (err?.statusCode === 409 || isSafetyError(err, safetyGate)) {
        const gateState = safetyGate?.state?.() ?? {};
        return sendJson(res, 409, {
          ok: false,
          error: err.message,
          ...(err?.holder ? { holder: err.holder } : {}),
          killed: !!gateState.killed,
          paused: !!gateState.paused,
        });
      }
      if (
        err?.statusCode === 400 ||
        err?.statusCode === 410 ||
        err?.statusCode === 413
      ) {
        return sendJson(res, err.statusCode, { ok: false, error: err.message });
      }
      return sendJson(res, 500, {
        ok: false,
        error: err?.message || "Internal bridge error.",
      });
    }
  });

  function listen() {
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", reject);
        const addr = server.address();
        actualPort = typeof addr === "object" && addr ? addr.port : port;
        resolve({ host: "127.0.0.1", port: actualPort, tokenPath, token });
      });
    });
  }

  function close() {
    unsubscribeGate?.();
    if (ownsHub) agentHub.destroy();
    return new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    });
  }

  return {
    server,
    token,
    agentHub,
    get port() {
      return actualPort;
    },
    listen,
    close,
  };
}

module.exports = {
  createBridge,
  loadOrCreateToken,
  DEFAULT_BRIDGE_PORT,
  MAX_BODY_BYTES,
};
