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

  // tools/list exposes all 6 tools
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
    ],
  );
  assert.equal(TOOLS.length, 6);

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
