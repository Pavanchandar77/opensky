const test = require("node:test");
const assert = require("node:assert/strict");
const { createAgentHub } = require("../app/agent-hub");
const { createSafetyGate } = require("../app/safety-gate");
const { createSwarm } = require("../app/swarm");

test("swarm role-based auto-assignment, synonym matching, load balancing, and unmatched unassigned", () => {
  const hub = createAgentHub();
  const planner = hub.register({ name: "Chief", role: "coordinator" });
  const modelerA = hub.register({ name: "ModelerA", role: "model" });
  const modelerB = hub.register({ name: "ModelerB", role: "modeling" });
  const materials = hub.register({ name: "LookDev", role: "texture" });
  const qa = hub.register({ name: "Verifier", role: "review" });
  const swarm = createSwarm({ agentHub: hub });

  const plan = swarm.plan({
    goal: "build a building",
    subtasks: [
      { id: "plan", title: "Plan building layout", role: "planner" },
      {
        id: "model-1",
        title: "Model foundation and walls",
        role: "modeling",
        dependsOn: ["plan"],
      },
      {
        id: "model-2",
        title: "Model roof and windows",
        role: "modeling",
        dependsOn: ["plan"],
      },
      {
        id: "materials",
        title: "Apply materials and lighting",
        role: "materials",
        dependsOn: ["model-1", "model-2"],
      },
      {
        id: "qa",
        title: "Review the building",
        role: "qa",
        dependsOn: ["materials"],
      },
      {
        id: "audio",
        title: "Add ambient sound",
        role: "audio-design",
      },
    ],
  });

  const byId = Object.fromEntries(plan.tasks.map((t) => [t.id, t]));
  assert.equal(byId.plan.assignee, planner.agentId);
  assert.equal(byId.plan.status, "ready");
  // Load balanced across ModelerA and ModelerB (tie-break by registration order).
  assert.equal(byId["model-1"].assignee, modelerA.agentId);
  assert.equal(byId["model-2"].assignee, modelerB.agentId);
  assert.equal(byId["model-1"].status, "pending");
  assert.equal(byId.materials.assignee, materials.agentId);
  assert.equal(byId.qa.assignee, qa.agentId);
  // Unmatched role stays unassigned so any agent can claim it.
  assert.equal(byId.audio.assignee, null);
  assert.equal(byId.audio.status, "ready");
});

test("swarm auto-assigns by title keywords and agent capabilities when role is omitted", () => {
  const agents = [
    {
      agentId: "a1",
      name: "Sculptor",
      role: "",
      capabilities: ["3d", "geometry"],
    },
    { agentId: "a2", name: "Inspector", role: "", capabilities: ["verify"] },
  ];
  const mockHub = {
    list: () => ({ agents }),
    get: (id) => agents.find((a) => a.agentId === id) || null,
  };
  const swarm = createSwarm({ agentHub: mockHub });

  const plan = swarm.plan({
    goal: "check geometry",
    subtasks: [
      { id: "m", title: "Sculpt the tower geometry" },
      { id: "q", title: "Verify structural integrity" },
      { id: "u", title: "Upload final invoice" },
    ],
  });

  const byId = Object.fromEntries(plan.tasks.map((t) => [t.id, t]));
  assert.equal(byId.m.assignee, "a1");
  assert.equal(byId.q.assignee, "a2");
  assert.equal(byId.u.assignee, null);
});

test("swarm deterministic goal splitter handles single-clause and multi-clause goals", () => {
  const hub = createAgentHub();
  const chief = hub.register({ name: "Lead", role: "planner" });
  const swarm = createSwarm({ agentHub: hub });

  const single = swarm.plan({ goal: "build a building" });
  assert.equal(single.tasks.length, 1);
  assert.equal(single.tasks[0].title, "Plan and coordinate: build a building");
  assert.equal(single.tasks[0].role, "planner");
  assert.deepEqual(single.tasks[0].payload, { goal: "build a building" });
  assert.equal(single.tasks[0].assignee, chief.agentId);

  const multi = swarm.plan({
    goal: "1. Sketch layout\n2. Model facade; Apply lighting, then Export render and then Verify output",
  });
  assert.equal(multi.tasks.length, 5);
  assert.deepEqual(
    multi.tasks.map((t) => t.title),
    [
      "Sketch layout",
      "Model facade",
      "Apply lighting",
      "Export render",
      "Verify output",
    ],
  );
  assert.equal(multi.tasks[0].status, "ready");
  for (let i = 1; i < multi.tasks.length; i++) {
    assert.equal(multi.tasks[i].status, "pending");
    assert.deepEqual(multi.tasks[i].dependsOn, [multi.tasks[i - 1].taskId]);
  }
});

test("swarm plan validation rejects empty goal, unknown assignee, unknown/self/duplicate/cycle deps with 400", () => {
  const hub = createAgentHub();
  const swarm = createSwarm({ agentHub: hub });

  for (const invalid of [
    { goal: "" },
    { goal: "   " },
    { goal: "valid", subtasks: [] },
    {
      goal: "unknown assignee",
      subtasks: [{ title: "x", assignee: "nobody" }],
    },
    {
      goal: "duplicate ids",
      subtasks: [
        { id: "a", title: "one" },
        { id: "a", title: "two" },
      ],
    },
    {
      goal: "self dep",
      subtasks: [{ id: "a", title: "one", dependsOn: ["a"] }],
    },
    {
      goal: "unknown dep",
      subtasks: [{ id: "a", title: "one", dependsOn: ["missing"] }],
    },
    {
      goal: "cycle",
      subtasks: [
        { id: "a", title: "one", dependsOn: ["b"] },
        { id: "b", title: "two", dependsOn: ["a"] },
      ],
    },
  ]) {
    assert.throws(
      () => swarm.plan(invalid),
      (err) => err.statusCode === 400,
    );
  }
});

test("swarm DAG unlocking waits for ALL dependencies and enforces claim/complete/fail 409 rules", () => {
  const hub = createAgentHub();
  const botA = hub.register({ name: "BotA", role: "modeling" });
  const botB = hub.register({ name: "BotB", role: "materials" });
  const swarm = createSwarm({ agentHub: hub });

  const emitted = [];
  swarm.subscribe((ev) => emitted.push(ev));

  const plan = swarm.plan({
    goal: "DAG unlock test",
    subtasks: [
      { id: "a", title: "Part A", assignee: "BotA" },
      { id: "b", title: "Part B", assignee: "BotB" },
      { id: "c", title: "Merge A and B", dependsOn: ["a", "b"] },
    ],
  });
  const [taskA, taskB, taskC] = plan.tasks;
  assert.equal(taskA.assignee, botA.agentId);
  assert.equal(taskB.assignee, botB.agentId);
  assert.equal(taskC.status, "pending");

  // Claiming blocked task -> 409
  assert.throws(
    () => swarm.claim(taskC.taskId, { agentId: botA.agentId }),
    (err) => err.statusCode === 409 && /blocked/i.test(err.message),
  );

  // Claiming task assigned to another agent -> 409
  assert.throws(
    () => swarm.claim(taskA.taskId, { agentId: botB.agentId }),
    (err) => err.statusCode === 409 && /assigned to another/i.test(err.message),
  );

  // Claiming by agent name works; double-claim -> 409
  const claimedA = swarm.claim(taskA.taskId, { agentId: "BotA" });
  assert.equal(claimedA.status, "in_progress");
  assert.equal(claimedA.assignee, botA.agentId);

  assert.throws(
    () => swarm.claim(taskA.taskId, { agentId: botA.agentId }),
    (err) => err.statusCode === 409 && /already claimed/i.test(err.message),
  );
  assert.throws(
    () => swarm.claim(taskA.taskId, { agentId: botB.agentId }),
    (err) => err.statusCode === 409 && /already claimed/i.test(err.message),
  );

  // Completing A does NOT unlock C because B is not done yet
  const compA = swarm.complete(taskA.taskId, {
    agentId: botA.agentId,
    result: { part: "A" },
    nextMessage: "Part A done",
  });
  assert.equal(compA.unlocked.length, 0);
  assert.equal(
    swarm.listTasks({ goalId: plan.goalId }).tasks.find((t) => t.id === "c")
      .status,
    "pending",
  );

  // Claim and complete B -> unlocks C and sends handoff
  swarm.claim(taskB.taskId, { agentId: botB.agentId });
  const compB = swarm.complete(taskB.taskId, {
    agentId: botB.agentId,
    nextMessage: { to: "BotA", text: "Part B done", data: { ok: true } },
  });
  assert.equal(compB.unlocked.length, 1);
  assert.equal(compB.unlocked[0].taskId, taskC.taskId);
  assert.equal(compB.unlocked[0].status, "ready");

  // Unassigned C can be claimed by any agent
  const claimedC = swarm.claim(taskC.taskId, { agentId: botA.agentId });
  assert.equal(claimedC.status, "in_progress");
  swarm.complete(taskC.taskId, { agentId: botA.agentId });

  const listed = swarm.listTasks({ goalId: plan.goalId });
  assert.equal(listed.goals[0].status, "done");
  assert.equal(listed.goals[0].counts.done, 3);
  assert.ok(emitted.some((e) => e.type === "goal:completed"));
});

test("swarm fail marks task failed, posts alert, and keeps dependents pending", () => {
  const hub = createAgentHub();
  const bot = hub.register({ name: "Worker" });
  const swarm = createSwarm({ agentHub: hub });

  const plan = swarm.plan({
    goal: "fail test",
    subtasks: [
      { id: "first", title: "Step 1", assignee: bot.agentId },
      { id: "second", title: "Step 2", dependsOn: ["first"] },
    ],
  });

  swarm.claim(plan.tasks[0].taskId, { agentId: bot.agentId });
  const failed = swarm.fail(plan.tasks[0].taskId, {
    agentId: bot.agentId,
    error: "Viewport crashed",
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "Viewport crashed");

  const tasks = swarm.listTasks({ goalId: plan.goalId });
  assert.equal(tasks.goals[0].status, "failed");
  assert.equal(tasks.tasks[1].status, "pending");

  const alerts = swarm.readMessages({ channel: "alerts" });
  assert.equal(alerts.messages.length, 1);
  assert.match(alerts.messages[0].text, /Viewport crashed/);
});

test("swarm message bus supports direct vs broadcast, name resolution, since cursor, and ring buffer bound", () => {
  const hub = createAgentHub();
  const alice = hub.register({ name: "Alice" });
  const bob = hub.register({ name: "Bob" });
  const swarm = createSwarm({ agentHub: hub, messageLimit: 4 });

  const m1 = swarm.postMessage({
    from: alice.agentId,
    to: "Bob",
    channel: "handoff",
    text: "Private to Bob",
  });
  assert.equal(m1.to, bob.agentId);
  assert.equal(m1.toName, "Bob");

  const m2 = swarm.postMessage({
    from: alice.agentId,
    text: "Broadcast to all",
  });
  assert.equal(m2.to, null);

  // Reading for Alice excludes direct message to Bob, includes broadcast
  const forAlice = swarm.readMessages({ for: alice.agentId });
  assert.deepEqual(
    forAlice.messages.map((m) => m.text),
    ["Broadcast to all"],
  );

  // Reading for Bob (by name) includes both direct and broadcast
  const forBob = swarm.readMessages({ for: "Bob" });
  assert.deepEqual(
    forBob.messages.map((m) => m.text),
    ["Private to Bob", "Broadcast to all"],
  );
  assert.equal(forBob.lastSeq, m2.seq);

  // Cursor filtering
  const since1 = swarm.readMessages({ for: bob.agentId, since: m1.seq });
  assert.deepEqual(
    since1.messages.map((m) => m.seq),
    [m2.seq],
  );

  // Ring buffer drops oldest when exceeding messageLimit (4)
  swarm.postMessage({ text: "msg-3" });
  swarm.postMessage({ text: "msg-4" });
  swarm.postMessage({ text: "msg-5" });
  const all = swarm.readMessages();
  assert.equal(all.messages.length, 4);
  assert.deepEqual(
    all.messages.map((m) => m.text),
    ["Broadcast to all", "msg-3", "msg-4", "msg-5"],
  );
});

test("swarm blackboard manages versions and throws 409 with currentVersion on conflict", () => {
  const swarm = createSwarm();

  assert.throws(
    () => swarm.getState("missing.key"),
    (err) => err.statusCode === 404,
  );

  // Version starts at 1; expectedVersion 0 succeeds for new key
  const v1 = swarm.setState("building.dimensions", {
    value: { width: 20, height: 40 },
    expectedVersion: 0,
    updatedBy: "Chief",
  });
  assert.equal(v1.version, 1);
  assert.equal(v1.updatedBy, "Chief");

  // Conflict when expectedVersion is stale
  assert.throws(
    () =>
      swarm.setState("building.dimensions", {
        value: { width: 30, height: 40 },
        expectedVersion: 0,
      }),
    (err) => err.statusCode === 409 && err.currentVersion === 1,
  );

  // Correct expectedVersion increments to 2
  const v2 = swarm.setState("building.dimensions", {
    value: { width: 30, height: 40 },
    expectedVersion: 1,
    updatedBy: "Modeler",
  });
  assert.equal(v2.version, 2);
  assert.deepEqual(swarm.getState("building.dimensions").value, {
    width: 30,
    height: 40,
  });
  assert.ok(swarm.getState().state["building.dimensions"]);
});

test("swarm halt cancels active tasks, blocks mutations with 409, and resets after safetyGate.beginRun()", () => {
  const hub = createAgentHub();
  const safetyGate = createSafetyGate();
  const bot = hub.register({ name: "Worker" });
  const swarm = createSwarm({ agentHub: hub, safetyGate });

  const plan = swarm.plan({
    goal: "halt test",
    subtasks: [
      { id: "a", title: "Active", assignee: bot.agentId },
      { id: "b", title: "Pending", dependsOn: ["a"] },
    ],
  });
  swarm.claim(plan.tasks[0].taskId, { agentId: bot.agentId });

  safetyGate.pressEscape(1000);
  safetyGate.pressEscape(1100);
  const firstHalt = swarm.halt("Stopped");
  assert.equal(firstHalt.alreadyHalted, false);
  // Idempotent second halt call in same stop cycle
  const secondHalt = swarm.halt("Stopped");
  assert.equal(secondHalt.alreadyHalted, true);

  const afterHalt = swarm.listTasks({ goalId: plan.goalId });
  assert.equal(afterHalt.goals[0].status, "cancelled");
  assert.ok(afterHalt.tasks.every((t) => t.status === "cancelled"));

  // Blocked while gate is killed
  assert.throws(
    () => swarm.plan({ goal: "new plan" }),
    (err) => err.statusCode === 409,
  );

  // After beginRun(), new plans succeed
  safetyGate.beginRun();
  const resumed = swarm.plan({ goal: "resumed goal" });
  assert.equal(resumed.status, "active");
});

test("agentHub subscribe emits lease:changed on grant, release, expiry, unregister, and drain", async () => {
  const hub = createAgentHub();
  const events = [];
  const unsub = hub.subscribe((ev) => events.push(ev));

  const a = hub.register({ name: "A" });
  const b = hub.register({ name: "B" });

  await hub.acquireLease({ agentId: a.agentId, ttlMs: 5000 });
  hub.releaseLease({ agentId: a.agentId });

  await hub.acquireLease({ agentId: a.agentId, ttlMs: 30 });
  await new Promise((r) => setTimeout(r, 50));
  hub.list(); // ensure expiry processed

  await hub.acquireLease({ agentId: a.agentId, ttlMs: 5000 });
  hub.unregister(a.agentId);

  await hub.acquireLease({ agentId: b.agentId, ttlMs: 5000 });
  hub.drain("Stopped");

  unsub();
  assert.deepEqual(
    events.map((e) => e.reason),
    [
      "grant",
      "release",
      "grant",
      "expiry",
      "grant",
      "unregister",
      "grant",
      "drain",
    ],
  );
  assert.ok(events.every((e) => e.type === "lease:changed"));
});
