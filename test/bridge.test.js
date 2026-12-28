const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const {
  createBridge,
  loadOrCreateToken,
  DEFAULT_BRIDGE_PORT,
} = require("../app/bridge");
const {
  createMcpServer,
  createBridgeClient,
  discoverToken,
  startStdioServer,
  TOOLS,
} = require("../app/mcp-bridge");
const { createSafetyGate } = require("../app/safety-gate");

test("loadOrCreateToken persists 32-byte hex token with 0600 permissions and respects env override", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-bridge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const tokenPath = path.join(dir, "nested", "bridge-token");
  const created = loadOrCreateToken(tokenPath, {});
  assert.match(created, /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);

  const reloaded = loadOrCreateToken(tokenPath, {});
  assert.equal(reloaded, created);

  const overridden = loadOrCreateToken(tokenPath, {
    OPENSKY_BRIDGE_TOKEN: "env-secret-token",
  });
  assert.equal(overridden, "env-secret-token");
  assert.equal(discoverToken({ tokenPath, env: {} }), created);
  assert.equal(
    discoverToken({ tokenPath, env: { OPENSKY_BRIDGE_TOKEN: "override" } }),
    "override",
  );
});

test("createBridge binds strictly to 127.0.0.1, enforces Bearer auth, and serves all endpoints", async (t) => {
  assert.equal(DEFAULT_BRIDGE_PORT, 38417);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-bridge-http-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const tokenPath = path.join(dir, "bridge-token");
  const safetyGate = createSafetyGate();
  const tasks = [];
  const executed = [];
  const annotations = [];
  let stopped = 0;

  const bridge = createBridge({
    port: 0,
    tokenPath,
    safetyGate,
    getHealth: () => ({
      version: "0.9.19",
      provider: "groq",
      busy: false,
      speed: "turbo",
    }),
    getScreenshot: async () => ({
      image: "data:image/jpeg;base64,/9j/4AAQ",
      width: 1280,
      height: 720,
      mimeType: "image/jpeg",
    }),
    runTask: async (prompt) => {
      tasks.push(prompt);
      return { handled: true, prompt };
    },
    executeSteps: async (steps) => {
      executed.push(steps);
      return "Executed";
    },
    onAnnotate: (annotation) => {
      annotations.push(annotation);
    },
    onStop: () => {
      stopped++;
    },
  });

  const info = await bridge.listen();
  t.after(() => bridge.close());

  assert.equal(info.host, "127.0.0.1");
  assert.equal(bridge.server.address().address, "127.0.0.1");
  assert.ok(info.port > 0);

  const url = `http://127.0.0.1:${info.port}`;
  const auth = { Authorization: `Bearer ${info.token}` };

  // Unauthorized requests return 401
  const noAuth = await fetch(`${url}/v1/health`);
  assert.equal(noAuth.status, 401);
  const badAuth = await fetch(`${url}/v1/health`, {
    headers: { Authorization: "Bearer wrong-token" },
  });
  assert.equal(badAuth.status, 401);

  // GET /v1/health
  const healthRes = await fetch(`${url}/v1/health`, { headers: auth });
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), {
    ok: true,
    version: "0.9.19",
    provider: "groq",
    busy: false,
    paused: false,
    killed: false,
    speed: "turbo",
    bridgePort: info.port,
    registeredAgents: 0,
    activeLease: null,
    queueDepth: 0,
  });

  // GET /v1/screenshot
  const shotRes = await fetch(`${url}/v1/screenshot`, { headers: auth });
  assert.equal(shotRes.status, 200);
  assert.deepEqual(await shotRes.json(), {
    ok: true,
    image: "data:image/jpeg;base64,/9j/4AAQ",
    width: 1280,
    height: 720,
    mimeType: "image/jpeg",
  });

  // POST /v1/annotate
  const annRes = await fetch(`${url}/v1/annotate`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({
      kind: "box",
      x: 100,
      y: 120,
      w: 200,
      h: 80,
      text: "Click here",
    }),
  });
  assert.equal(annRes.status, 200);
  assert.equal(annotations.length, 1);
  assert.equal(annotations[0].kind, "box");

  // Invalid annotation rejected with 400
  const badAnn = await fetch(`${url}/v1/annotate`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "box", x: 950, y: 950, w: 200, h: 200 }),
  });
  assert.equal(badAnn.status, 400);

  // POST /v1/steps validates and executes
  const stepsRes = await fetch(`${url}/v1/steps`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({
      steps: [{ action: "press", text: "Command+C" }],
    }),
  });
  assert.equal(stepsRes.status, 200);
  assert.deepEqual(executed[0], [{ action: "press", text: "primary+c" }]);

  // Disallowed step rejected with 400
  const badSteps = await fetch(`${url}/v1/steps`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({
      steps: [{ action: "open", text: "/bin/sh" }],
    }),
  });
  assert.equal(badSteps.status, 400);

  // Oversized body (>256KB) rejected with 413
  const hugeRes = await fetch(`${url}/v1/task`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "x".repeat(270 * 1024) }),
  });
  assert.equal(hugeRes.status, 413);

  // POST /v1/task
  const taskRes = await fetch(`${url}/v1/task`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "copy" }),
  });
  assert.equal(taskRes.status, 200);
  assert.deepEqual(tasks, ["copy"]);

  // Safety gate blocks mutating endpoints with 409 after physical mouse takeover
  safetyGate.startExecution({ x: 100, y: 100 }, 1000);
  assert.equal(safetyGate.sampleCursor({ x: 200, y: 100 }, 1500), true);

  for (const [route, payload] of [
    ["/v1/task", { prompt: "scroll down" }],
    ["/v1/steps", { steps: [{ action: "scroll", dy: 100 }] }],
    ["/v1/annotate", { kind: "ring", x: 500, y: 500 }],
  ]) {
    const blocked = await fetch(`${url}${route}`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    assert.equal(blocked.status, 409, route);
    const body = await blocked.json();
    assert.equal(body.paused, true);
  }

  // Reset safety gate, then test POST /v1/stop & double-Esc 409 blocking
  safetyGate.beginRun();
  const stopRes = await fetch(`${url}/v1/stop`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(stopRes.status, 200);
  assert.deepEqual(await stopRes.json(), { ok: true, killed: true });
  assert.equal(stopped, 1);
  assert.equal(safetyGate.state().killed, true);

  const afterStop = await fetch(`${url}/v1/task`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "open chrome" }),
  });
  assert.equal(afterStop.status, 409);
  assert.equal((await afterStop.json()).killed, true);

  // Double-Esc also blocks
  safetyGate.beginRun();
  safetyGate.pressEscape(5000);
  safetyGate.pressEscape(5100);
  const afterEsc = await fetch(`${url}/v1/steps`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ steps: [{ action: "scroll", dy: 100 }] }),
  });
  assert.equal(afterEsc.status, 409);
});

test("MCP JSON-RPC 2.0 server handles initialize, tools/list, tools/call, and safety-gate 409", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const safetyGate = createSafetyGate();
  const bridge = createBridge({
    port: 0,
    tokenPath: path.join(dir, "bridge-token"),
    safetyGate,
    getHealth: () => ({
      version: "0.9.19",
      provider: "groq",
      busy: false,
      speed: "turbo",
    }),
    getScreenshot: async () => ({
      image: "data:image/jpeg;base64,AAAA",
      width: 800,
      height: 600,
      mimeType: "image/jpeg",
    }),
    runTask: async (prompt) => ({ prompt, ran: true }),
    executeSteps: async (steps) => ({ count: steps.length }),
    onAnnotate: () => {},
    onStop: () => {},
  });
  const info = await bridge.listen();
  t.after(() => bridge.close());

  const client = createBridgeClient({ port: info.port, token: info.token });
  const mcp = createMcpServer({ client });

  // initialize
  const init = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05" },
  });
  assert.equal(init.id, 1);
  assert.equal(init.result.serverInfo.name, "opensky-mcp");

  // notifications/initialized produces no response
  const notif = await mcp.handleMessage({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(notif, null);

  // ping
  assert.deepEqual(
    await mcp.handleMessage({ jsonrpc: "2.0", id: 2, method: "ping" }),
    { jsonrpc: "2.0", id: 2, result: {} },
  );

  // tools/list exposes all 17 tools
  const list = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/list",
  });
  assert.deepEqual(
    list.result.tools.map((tool) => tool.name),
    [
      "opensky_status",
      "opensky_screenshot",
      "opensky_run_task",
      "opensky_execute_steps",
      "opensky_annotate",
      "opensky_stop",
      "opensky_list_agents",
      "opensky_acquire_lease",
      "opensky_release_lease",
      "opensky_swarm_plan",
      "opensky_swarm_tasks",
      "opensky_swarm_claim",
      "opensky_swarm_complete",
      "opensky_send_message",
      "opensky_read_messages",
      "opensky_get_state",
      "opensky_set_state",
    ],
  );
  assert.equal(TOOLS.length, 17);

  // tools/call -> opensky_status
  const statusCall = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "opensky_status", arguments: {} },
  });
  assert.equal(JSON.parse(statusCall.result.content[0].text).provider, "groq");

  // tools/call -> opensky_screenshot
  const shotCall = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "opensky_screenshot", arguments: {} },
  });
  assert.equal(shotCall.result.content[0].type, "image");
  assert.equal(shotCall.result.content[0].data, "AAAA");

  // tools/call -> opensky_run_task, opensky_execute_steps, opensky_annotate
  const taskCall = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "opensky_run_task", arguments: { prompt: "copy" } },
  });
  assert.equal(JSON.parse(taskCall.result.content[0].text).result.ran, true);

  const stepsCall = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: {
      name: "opensky_execute_steps",
      arguments: { steps: [{ action: "scroll", dy: 200 }] },
    },
  });
  assert.equal(JSON.parse(stepsCall.result.content[0].text).result.count, 1);

  const annCall = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 8,
    method: "tools/call",
    params: {
      name: "opensky_annotate",
      arguments: { kind: "ring", x: 500, y: 500 },
    },
  });
  assert.equal(JSON.parse(annCall.result.content[0].text).ok, true);

  // tools/call -> opensky_stop trips safety gate; subsequent task call reports isError
  const stopCall = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: { name: "opensky_stop", arguments: {} },
  });
  assert.equal(JSON.parse(stopCall.result.content[0].text).killed, true);

  const blockedCall = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: { name: "opensky_run_task", arguments: { prompt: "paste" } },
  });
  assert.equal(blockedCall.result.isError, true);
  assert.match(blockedCall.result.content[0].text, /Double-Esc/);

  // Stdio framing smoke test
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const lines = [];
  stdout.on("data", (chunk) => lines.push(chunk.toString("utf8")));
  const stdio = startStdioServer({ stdin, stdout, client });
  t.after(() => stdio.rl.close());
  stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" }) + "\n",
  );
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(JSON.parse(lines.join("").trim()), {
    jsonrpc: "2.0",
    id: 99,
    result: {},
  });
});

test("multi-agent HTTP bridge: register, heartbeat, concurrent screenshots/annotations, lease contention, and human takeover", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-multi-agent-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const safetyGate = createSafetyGate();
  const annotations = [];
  const executionLog = [];
  let inFlight = 0;
  let maxConcurrent = 0;

  const bridge = createBridge({
    port: 0,
    tokenPath: path.join(dir, "bridge-token"),
    safetyGate,
    getHealth: () => ({ version: "0.9.19", provider: "groq", busy: false }),
    getScreenshot: async () => {
      await new Promise((r) => setTimeout(r, 15));
      return {
        image: "data:image/jpeg;base64,SHOT",
        width: 1280,
        height: 720,
        mimeType: "image/jpeg",
      };
    },
    runTask: async (prompt) => {
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      executionLog.push(`task:start:${prompt}`);
      await new Promise((r) => setTimeout(r, 35));
      executionLog.push(`task:end:${prompt}`);
      inFlight--;
      return { prompt };
    },
    executeSteps: async (steps) => {
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      executionLog.push(`steps:start:${steps.length}`);
      await new Promise((r) => setTimeout(r, 35));
      executionLog.push(`steps:end:${steps.length}`);
      inFlight--;
      return { count: steps.length };
    },
    onAnnotate: (annotation) => {
      annotations.push(annotation);
    },
    onStop: () => {},
  });

  const info = await bridge.listen();
  t.after(() => bridge.close());

  const url = `http://127.0.0.1:${info.port}`;
  const auth = {
    Authorization: `Bearer ${info.token}`,
    "Content-Type": "application/json",
  };

  // Auth required on new endpoints
  assert.equal((await fetch(`${url}/v1/agents`)).status, 401);
  assert.equal(
    (await fetch(`${url}/v1/agents/register`, { method: "POST" })).status,
    401,
  );
  assert.equal(
    (await fetch(`${url}/v1/lease/acquire`, { method: "POST" })).status,
    401,
  );

  // Register multiple agents
  const chiefRes = await fetch(`${url}/v1/agents/register`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      name: "Chief",
      role: "coordinator",
      priority: 10,
    }),
  });
  assert.equal(chiefRes.status, 200);
  const chief = (await chiefRes.json()).agent;

  const archRes = await fetch(`${url}/v1/agents/register`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      name: "Architect",
      role: "coding",
      priority: 5,
    }),
  });
  assert.equal(archRes.status, 200);
  const arch = (await archRes.json()).agent;
  assert.notEqual(chief.agentId, arch.agentId);
  assert.notEqual(chief.color, arch.color);

  // Re-registering same name updates lastSeenAt without creating duplicate
  await new Promise((r) => setTimeout(r, 5));
  const reChief = await (
    await fetch(`${url}/v1/agents/register`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "Chief", role: "lead" }),
    })
  ).json();
  assert.equal(reChief.agentId, chief.agentId);
  assert.ok(reChief.agent.lastSeenAt >= chief.lastSeenAt);

  // Heartbeat
  const hbRes = await fetch(
    `${url}/v1/agents/${encodeURIComponent(arch.agentId)}/heartbeat`,
    { method: "POST", headers: auth, body: "{}" },
  );
  assert.equal(hbRes.status, 200);
  assert.ok((await hbRes.json()).agent.lastSeenAt >= arch.lastSeenAt);

  // Health & GET /v1/agents reflect registered agents
  const health = await (
    await fetch(`${url}/v1/health`, { headers: auth })
  ).json();
  assert.equal(health.registeredAgents, 2);
  assert.equal(health.activeLease, null);
  assert.equal(health.queueDepth, 0);

  const agentsList = await (
    await fetch(`${url}/v1/agents`, { headers: auth })
  ).json();
  assert.equal(agentsList.agents.length, 2);

  // Concurrent screenshots & color/name-tagged annotations while another bot holds lease
  const leaseChief = await fetch(`${url}/v1/lease/acquire`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ agentId: chief.agentId, ttlMs: 5000 }),
  });
  assert.equal(leaseChief.status, 200);

  const [shotA, shotB, annChief, annArch, annOverride] = await Promise.all([
    fetch(`${url}/v1/screenshot`, {
      headers: { ...auth, "X-Opensky-Agent": chief.agentId },
    }),
    fetch(`${url}/v1/screenshot`, {
      headers: { ...auth, "X-Opensky-Agent": arch.agentId },
    }),
    fetch(`${url}/v1/annotate`, {
      method: "POST",
      headers: { ...auth, "X-Opensky-Agent": chief.agentId },
      body: JSON.stringify({ kind: "callout", x: 120, y: 120 }),
    }),
    fetch(`${url}/v1/annotate`, {
      method: "POST",
      headers: { ...auth, "X-Opensky-Agent": arch.agentId },
      body: JSON.stringify({ kind: "ring", x: 400, y: 300 }),
    }),
    fetch(`${url}/v1/annotate`, {
      method: "POST",
      headers: { ...auth, "X-Opensky-Agent": arch.agentId },
      body: JSON.stringify({
        kind: "box",
        x: 50,
        y: 50,
        w: 100,
        h: 100,
        text: "Custom label",
        color: "ok",
      }),
    }),
  ]);
  assert.equal(shotA.status, 200);
  assert.equal(shotB.status, 200);
  assert.equal(annChief.status, 200);
  assert.equal(annArch.status, 200);
  assert.equal(annOverride.status, 200);

  const annChiefBody = (await annChief.json()).annotation;
  assert.equal(annChiefBody.text, "Chief");
  assert.equal(annChiefBody.color, chief.color);

  const annArchBody = (await annArch.json()).annotation;
  assert.equal(annArchBody.text, "Architect");
  assert.equal(annArchBody.color, arch.color);

  const annOverrideBody = (await annOverride.json()).annotation;
  assert.equal(annOverrideBody.text, "Custom label");
  assert.equal(annOverrideBody.color, "ok");

  // Chief already holds explicit lease: /v1/steps reuses it and does NOT release it
  const chiefSteps = await fetch(`${url}/v1/steps`, {
    method: "POST",
    headers: { ...auth, "X-Opensky-Agent": chief.agentId },
    body: JSON.stringify({ steps: [{ action: "scroll", dy: 100 }] }),
  });
  assert.equal(chiefSteps.status, 200);
  const midHealth = await (
    await fetch(`${url}/v1/health`, { headers: auth })
  ).json();
  assert.equal(midHealth.activeLease.agentId, chief.agentId);

  // Lease contention: Architect queues behind Chief; 423 returned on timeout
  const archQueued = fetch(`${url}/v1/lease/acquire`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      agentId: arch.agentId,
      ttlMs: 5000,
      waitMs: 3000,
    }),
  });
  await new Promise((r) => setTimeout(r, 20));
  const lockedTimeout = await fetch(`${url}/v1/lease/acquire`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      agentId: "timeout-bot",
      ttlMs: 1000,
      waitMs: 30,
    }),
  });
  assert.equal(lockedTimeout.status, 423);
  const lockedBody = await lockedTimeout.json();
  assert.equal(lockedBody.holder.agentId, chief.agentId);
  assert.equal(lockedBody.queueDepth, 1);

  // Releasing Chief wakes Architect immediately
  const relChief = await fetch(`${url}/v1/lease/release`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ agentId: chief.agentId }),
  });
  assert.equal(relChief.status, 200);
  assert.equal((await relChief.json()).wokenAgentId, arch.agentId);
  assert.equal((await archQueued).status, 200);

  // TTL auto-expiry prevents deadlocks when Architect doesn't release
  await fetch(`${url}/v1/lease/acquire`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ agentId: arch.agentId, ttlMs: 45 }),
  });
  const chiefAfterTtl = await fetch(`${url}/v1/lease/acquire`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      agentId: chief.agentId,
      ttlMs: 5000,
      waitMs: 1000,
    }),
  });
  assert.equal(chiefAfterTtl.status, 200);
  await fetch(`${url}/v1/lease/release`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ agentId: chief.agentId }),
  });

  // Concurrent /v1/task and /v1/steps without explicit leases serialize strictly
  executionLog.length = 0;
  maxConcurrent = 0;
  const [t1, t2, t3] = await Promise.all([
    fetch(`${url}/v1/task`, {
      method: "POST",
      headers: { ...auth, "X-Opensky-Agent": chief.agentId },
      body: JSON.stringify({ prompt: "one" }),
    }),
    fetch(`${url}/v1/steps`, {
      method: "POST",
      headers: { ...auth, "X-Opensky-Agent": arch.agentId },
      body: JSON.stringify({ steps: [{ action: "scroll", dy: 50 }] }),
    }),
    fetch(`${url}/v1/task`, {
      method: "POST",
      headers: auth, // anonymous fallback
      body: JSON.stringify({ prompt: "anon" }),
    }),
  ]);
  assert.equal(t1.status, 200);
  assert.equal(t2.status, 200);
  assert.equal(t3.status, 200);
  assert.equal(maxConcurrent, 1);

  // Human takeover (physical mouse pause) revokes active lease and drains queued bots immediately
  await fetch(`${url}/v1/lease/acquire`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ agentId: chief.agentId, ttlMs: 5000 }),
  });
  const queuedTask = fetch(`${url}/v1/task`, {
    method: "POST",
    headers: { ...auth, "X-Opensky-Agent": arch.agentId },
    body: JSON.stringify({ prompt: "queued during mouse takeover" }),
  });
  await new Promise((r) => setTimeout(r, 20));
  safetyGate.startExecution({ x: 100, y: 100 }, 1000);
  assert.equal(safetyGate.sampleCursor({ x: 250, y: 100 }, 1500), true);
  const drainedRes = await queuedTask;
  assert.equal(drainedRes.status, 409);
  const drainedJson = await drainedRes.json();
  assert.equal(drainedJson.paused, true);
  assert.match(drainedJson.error, /Paused — you took over/);
  assert.equal(
    (await (await fetch(`${url}/v1/agents`, { headers: auth })).json())
      .activeLease,
    null,
  );

  // Reset gate, test double-Esc and /v1/stop drain
  safetyGate.beginRun();
  await fetch(`${url}/v1/lease/acquire`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ agentId: chief.agentId, ttlMs: 5000 }),
  });
  const queuedEsc = fetch(`${url}/v1/lease/acquire`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      agentId: arch.agentId,
      ttlMs: 5000,
      waitMs: 5000,
    }),
  });
  await new Promise((r) => setTimeout(r, 20));
  safetyGate.pressEscape(5000);
  safetyGate.pressEscape(5100);
  const escRes = await queuedEsc;
  assert.equal(escRes.status, 409);
  assert.match((await escRes.json()).error, /Stopped/);

  safetyGate.beginRun();
  await fetch(`${url}/v1/lease/acquire`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ agentId: chief.agentId, ttlMs: 5000 }),
  });
  const queuedStop = fetch(`${url}/v1/steps`, {
    method: "POST",
    headers: { ...auth, "X-Opensky-Agent": arch.agentId },
    body: JSON.stringify({ steps: [{ action: "scroll", dy: 100 }] }),
  });
  await new Promise((r) => setTimeout(r, 20));
  const stopRes = await fetch(`${url}/v1/stop`, {
    method: "POST",
    headers: auth,
    body: "{}",
  });
  assert.equal(stopRes.status, 200);
  const stopDrained = await queuedStop;
  assert.equal(stopDrained.status, 409);
  assert.match((await stopDrained.json()).error, /Stopped/);

  // Unregister agent
  const delRes = await fetch(
    `${url}/v1/agents/${encodeURIComponent(arch.agentId)}`,
    { method: "DELETE", headers: auth },
  );
  assert.equal(delRes.status, 200);
  const afterDel = await (
    await fetch(`${url}/v1/agents`, { headers: auth })
  ).json();
  assert.deepEqual(
    afterDel.agents.map((a) => a.agentId),
    [chief.agentId],
  );
});

test("MCP bridge auto-registers with OPENSKY_AGENT_NAME, sends X-Opensky-Agent, exposes lease/agent tools, and unregisters on exit", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-multi-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const safetyGate = createSafetyGate();
  const seenAnnotations = [];
  const bridge = createBridge({
    port: 0,
    tokenPath: path.join(dir, "bridge-token"),
    safetyGate,
    getHealth: () => ({ version: "0.9.19", provider: "groq", busy: false }),
    onAnnotate: (ann) => seenAnnotations.push(ann),
    onStop: () => {},
  });
  const info = await bridge.listen();
  t.after(() => bridge.close());

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let buffer = "";
  const replies = [];
  stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let nl;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) replies.push(JSON.parse(line));
    }
  });

  const stdio = startStdioServer({
    stdin,
    stdout,
    env: {
      OPENSKY_BRIDGE_PORT: String(info.port),
      OPENSKY_BRIDGE_TOKEN: info.token,
      OPENSKY_AGENT_NAME: "Chief",
      OPENSKY_AGENT_ROLE: "coordinator",
    },
    exitOnSignal: false,
  });

  await stdio.ready;
  assert.ok(stdio.client.agentId);

  // Also test default OPENSKY_AGENT_NAME ("mcp-agent") on a second client
  const defaultClient = createBridgeClient({
    port: info.port,
    token: info.token,
    env: {},
  });
  const defaultReg = await defaultClient.register();
  assert.equal(defaultReg.agent.name, "mcp-agent");

  const sendRpc = async (msg) => {
    const before = replies.length;
    stdin.write(JSON.stringify(msg) + "\n");
    while (replies.length === before) {
      await new Promise((r) => setTimeout(r, 10));
    }
    return replies[replies.length - 1];
  };

  // opensky_list_agents shows both registered bots
  const listReply = await sendRpc({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "opensky_list_agents", arguments: {} },
  });
  const listed = JSON.parse(listReply.result.content[0].text);
  assert.equal(listed.agents.length, 2);

  // opensky_annotate sends X-Opensky-Agent header so Chief tags the overlay
  const annReply = await sendRpc({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "opensky_annotate",
      arguments: { kind: "callout", x: 300, y: 300 },
    },
  });
  assert.equal(annReply.result.isError, undefined);
  assert.equal(seenAnnotations[0].text, "Chief");
  assert.equal(seenAnnotations[0].agentId, stdio.client.agentId);

  // opensky_acquire_lease and opensky_release_lease
  const acqReply = await sendRpc({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "opensky_acquire_lease",
      arguments: { ttlMs: 5000, waitMs: 1000 },
    },
  });
  const acqData = JSON.parse(acqReply.result.content[0].text);
  assert.equal(acqData.ok, true);
  assert.equal(acqData.lease.agentId, stdio.client.agentId);

  const relReply = await sendRpc({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "opensky_release_lease", arguments: {} },
  });
  assert.equal(JSON.parse(relReply.result.content[0].text).released, true);

  // Closing stdin triggers unregister on exit
  stdin.end();
  await new Promise((r) => setTimeout(r, 50));
  const afterClose = await (
    await fetch(`http://127.0.0.1:${info.port}/v1/agents`, {
      headers: { Authorization: `Bearer ${info.token}` },
    })
  ).json();
  assert.deepEqual(
    afterClose.agents.map((a) => a.name),
    ["mcp-agent"],
  );
});

function createSseReader(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sawConnected = false;

  return {
    get sawConnected() {
      return sawConnected;
    },
    async read(count, timeoutMs = 2000) {
      const events = [];
      const deadline = Date.now() + timeoutMs;
      while (events.length < count && Date.now() < deadline) {
        let timer;
        const result = await Promise.race([
          reader.read(),
          new Promise((resolve) => {
            timer = setTimeout(
              () => resolve({ done: true, value: undefined }),
              Math.max(10, deadline - Date.now()),
            );
          }),
        ]);
        clearTimeout(timer);
        if (result.done) break;
        buffer += decoder.decode(result.value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (frame.startsWith(": connected")) {
            sawConnected = true;
            continue;
          }
          const parsed = {};
          for (const line of frame.split("\n")) {
            if (line.startsWith("id: ")) parsed.id = Number(line.slice(4));
            else if (line.startsWith("event: ")) parsed.event = line.slice(7);
            else if (line.startsWith("data: ")) {
              parsed.data = JSON.parse(line.slice(6));
            }
          }
          if (parsed.event) events.push(parsed);
        }
      }
      return events;
    },
    cancel() {
      return reader.cancel();
    },
  };
}

test("swarm HTTP endpoints, SSE events, 401 auth, human takeover, and clean close with open SSE stream", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-bridge-swarm-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const safetyGate = createSafetyGate();
  const bridge = createBridge({
    port: 0,
    tokenPath: path.join(dir, "bridge-token"),
    safetyGate,
  });
  const info = await bridge.listen();
  t.after(() => bridge.close());

  const url = `http://127.0.0.1:${info.port}`;
  const auth = {
    Authorization: `Bearer ${info.token}`,
    "Content-Type": "application/json",
  };

  // 401 without Bearer auth on all new swarm routes
  for (const [method, route] of [
    ["POST", "/v1/swarm/plan"],
    ["GET", "/v1/swarm/tasks"],
    ["POST", "/v1/swarm/tasks/t1/claim"],
    ["POST", "/v1/swarm/tasks/t1/complete"],
    ["POST", "/v1/swarm/tasks/t1/fail"],
    ["POST", "/v1/messages"],
    ["GET", "/v1/messages"],
    ["GET", "/v1/state"],
    ["PUT", "/v1/state/k"],
    ["POST", "/v1/state"],
    ["GET", "/v1/events"],
  ]) {
    const res = await fetch(`${url}${route}`, { method });
    assert.equal(res.status, 401, `${method} ${route}`);
  }

  // Register planner, modeling, materials, qa bots
  const reg = async (name, role) =>
    (
      await (
        await fetch(`${url}/v1/agents/register`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ name, role }),
        })
      ).json()
    ).agent;

  const chief = await reg("Chief", "planner");
  const modeler = await reg("Modeler", "modeling");
  const artist = await reg("Artist", "materials");

  // Open SSE filtered for Modeler
  const sseAbort = new AbortController();
  const sseRes = await fetch(
    `${url}/v1/events?agentId=${encodeURIComponent(modeler.agentId)}`,
    {
      headers: { Authorization: `Bearer ${info.token}` },
      signal: sseAbort.signal,
    },
  );
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get("content-type"), /text\/event-stream/);
  const sse = createSseReader(sseRes);

  // Plan 3D building workflow
  const planRes = await fetch(`${url}/v1/swarm/plan`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      goal: "build a building",
      subtasks: [
        { id: "plan", title: "Plan layout", role: "planner" },
        {
          id: "model",
          title: "Model geometry",
          role: "modeling",
          dependsOn: ["plan"],
        },
        {
          id: "materials",
          title: "Apply materials",
          role: "materials",
          dependsOn: ["model"],
        },
      ],
    }),
  });
  assert.equal(planRes.status, 200);
  const planData = await planRes.json();
  const [tPlan, tModel, tMaterials] = planData.tasks;
  assert.equal(tPlan.assignee, chief.agentId);
  assert.equal(tModel.assignee, modeler.agentId);
  assert.equal(tMaterials.assignee, artist.agentId);

  // Blackboard PUT/POST/GET + 404 + 409 currentVersion
  assert.equal(
    (await fetch(`${url}/v1/state?key=missing`, { headers: auth })).status,
    404,
  );
  const putRes = await fetch(`${url}/v1/state/building.dimensions`, {
    method: "PUT",
    headers: { ...auth, "X-Opensky-Agent": chief.agentId },
    body: JSON.stringify({
      value: { floors: 5 },
      expectedVersion: 0,
    }),
  });
  assert.equal(putRes.status, 200);
  assert.equal((await putRes.json()).version, 1);

  const conflictRes = await fetch(`${url}/v1/state`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      key: "building.dimensions",
      value: { floors: 6 },
      expectedVersion: 0,
    }),
  });
  assert.equal(conflictRes.status, 409);
  assert.equal((await conflictRes.json()).currentVersion, 1);

  // Claim and complete plan -> unlocks model + posts handoff
  const claimPlan = await fetch(
    `${url}/v1/swarm/tasks/${encodeURIComponent(tPlan.taskId)}/claim`,
    {
      method: "POST",
      headers: { ...auth, "X-Opensky-Agent": chief.agentId },
      body: "{}",
    },
  );
  assert.equal(claimPlan.status, 200);

  const compPlan = await fetch(
    `${url}/v1/swarm/tasks/${encodeURIComponent(tPlan.taskId)}/complete`,
    {
      method: "POST",
      headers: { ...auth, "X-Opensky-Agent": chief.agentId },
      body: JSON.stringify({
        result: { floors: 5 },
        nextMessage: { to: "Modeler", text: "Ready to model" },
      }),
    },
  );
  assert.equal(compPlan.status, 200);
  assert.equal((await compPlan.json()).unlocked.length, 1);

  // Direct message to Artist (Modeler's SSE should NOT receive this)
  await fetch(`${url}/v1/messages`, {
    method: "POST",
    headers: { ...auth, "X-Opensky-Agent": chief.agentId },
    body: JSON.stringify({ to: "Artist", text: "Private for Artist" }),
  });

  // Read SSE events delivered to Modeler so far
  // Expected: 3 task:created + 1 task:ready(plan) + 1 state:updated + 1 task:claimed + 1 task:completed + 1 task:ready(model) + 1 message(Ready to model) = 9
  const sseBatch1 = await sse.read(9);
  assert.equal(sse.sawConnected, true);
  assert.equal(sseBatch1.length, 9);
  assert.ok(
    !sseBatch1.some(
      (e) =>
        e.event === "message" && e.data.message.text === "Private for Artist",
    ),
  );

  // Replay via Last-Event-ID
  const replayRes = await fetch(`${url}/v1/events`, {
    headers: {
      Authorization: `Bearer ${info.token}`,
      "Last-Event-ID": String(sseBatch1[4].id),
    },
  });
  const replayReader = createSseReader(replayRes);
  const replayed = await replayReader.read(4);
  assert.ok(replayed.every((e) => e.id > sseBatch1[4].id));
  await replayReader.cancel();

  // Human takeover via double-Esc cancels active tasks and emits swarm:halted once
  safetyGate.pressEscape(1000);
  safetyGate.pressEscape(1100);
  const haltedBatch1 = await sse.read(2); // alert message + swarm:halted
  assert.ok(haltedBatch1.some((e) => e.event === "swarm:halted"));

  // Claims blocked with 409 while halted; reads/messages/state still work
  const blockedClaim = await fetch(
    `${url}/v1/swarm/tasks/${encodeURIComponent(tModel.taskId)}/claim`,
    {
      method: "POST",
      headers: { ...auth, "X-Opensky-Agent": modeler.agentId },
      body: "{}",
    },
  );
  assert.equal(blockedClaim.status, 409);
  assert.equal(
    (await fetch(`${url}/v1/swarm/tasks`, { headers: auth })).status,
    200,
  );
  assert.equal(
    (
      await fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "Post-halt note" }),
      })
    ).status,
    200,
  );

  // Reset safety gate, plan new task, then test POST /v1/stop emits exactly one swarm:halted
  safetyGate.beginRun();
  const plan2 = await (
    await fetch(`${url}/v1/swarm/plan`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ goal: "resume test" }),
    })
  ).json();
  assert.equal(plan2.status, "active");

  const stopRes = await fetch(`${url}/v1/stop`, {
    method: "POST",
    headers: auth,
    body: "{}",
  });
  assert.equal(stopRes.status, 200);

  // Drain events up to swarm:halted and verify only one swarm:halted occurred for this stop
  const afterStopEvents = await sse.read(4);
  const haltedEvents = afterStopEvents.filter(
    (e) => e.event === "swarm:halted",
  );
  assert.equal(haltedEvents.length, 1);

  // Leave an extra SSE client open without cancelling it and verify bridge.close() resolves cleanly
  const hangingSse = await fetch(`${url}/v1/events`, {
    headers: { Authorization: `Bearer ${info.token}` },
  });
  assert.equal(hangingSse.status, 200);

  sseAbort.abort();
  await bridge.close();
});

test("MCP swarm tools work via tools/call and propagate HTTP errors", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-swarm-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const safetyGate = createSafetyGate();
  const bridge = createBridge({
    port: 0,
    tokenPath: path.join(dir, "bridge-token"),
    safetyGate,
  });
  const info = await bridge.listen();
  t.after(() => bridge.close());

  const client = createBridgeClient({
    port: info.port,
    token: info.token,
    agentName: "LeadBot",
    agentRole: "planner",
  });
  await client.register();
  const mcp = createMcpServer({ client });

  const callTool = async (name, args = {}) =>
    mcp.handleMessage({
      jsonrpc: "2.0",
      id: Math.random(),
      method: "tools/call",
      params: { name, arguments: args },
    });

  // opensky_swarm_plan
  const planReply = await callTool("opensky_swarm_plan", {
    goal: "build a building",
    subtasks: [
      { id: "p", title: "Plan", role: "planner" },
      { id: "m", title: "Model", dependsOn: ["p"] },
    ],
  });
  assert.equal(planReply.result.isError, undefined);
  const planData = JSON.parse(planReply.result.content[0].text);
  assert.equal(planData.tasks[0].assignee, client.agentId);

  // opensky_swarm_tasks
  const tasksReply = await callTool("opensky_swarm_tasks", {
    goalId: planData.goalId,
  });
  assert.equal(JSON.parse(tasksReply.result.content[0].text).tasks.length, 2);

  // opensky_set_state & opensky_get_state
  const setReply = await callTool("opensky_set_state", {
    key: "blender.file",
    value: "/tmp/building.blend",
    expectedVersion: 0,
  });
  assert.equal(JSON.parse(setReply.result.content[0].text).version, 1);

  const getReply = await callTool("opensky_get_state", {
    key: "blender.file",
  });
  assert.equal(
    JSON.parse(getReply.result.content[0].text).value,
    "/tmp/building.blend",
  );

  // opensky_swarm_claim & opensky_swarm_complete
  const claimReply = await callTool("opensky_swarm_claim", {
    taskId: planData.tasks[0].taskId,
  });
  assert.equal(
    JSON.parse(claimReply.result.content[0].text).task.status,
    "in_progress",
  );

  const compReply = await callTool("opensky_swarm_complete", {
    taskId: planData.tasks[0].taskId,
    result: { ready: true },
    nextMessage: "Plan completed",
  });
  const compData = JSON.parse(compReply.result.content[0].text);
  assert.equal(compData.unlocked.length, 1);

  // opensky_send_message & opensky_read_messages
  const sendReply = await callTool("opensky_send_message", {
    channel: "handoff",
    text: "Extra details",
  });
  assert.equal(
    JSON.parse(sendReply.result.content[0].text).message.from,
    client.agentId,
  );

  const readReply = await callTool("opensky_read_messages", {
    channel: "handoff",
  });
  const readData = JSON.parse(readReply.result.content[0].text);
  assert.equal(readData.messages.length, 2);

  // Error propagation (404 / 409)
  const errReply = await callTool("opensky_get_state", { key: "nonexistent" });
  assert.equal(errReply.result.isError, true);
  assert.match(errReply.result.content[0].text, /not found/i);
});
