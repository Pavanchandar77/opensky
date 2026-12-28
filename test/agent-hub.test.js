const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createAgentHub,
  AGENT_PALETTE,
  ANONYMOUS_AGENT_ID,
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_LEASE_WAIT_MS,
} = require("../app/agent-hub");

test("agent registry registers, assigns distinct colors, deduplicates by name or agentId, and heartbeats", () => {
  let clock = 1000;
  const hub = createAgentHub({ now: () => clock });

  assert.equal(ANONYMOUS_AGENT_ID, "anonymous");
  assert.equal(DEFAULT_LEASE_TTL_MS, 30000);
  assert.equal(DEFAULT_LEASE_WAIT_MS, 15000);

  const chief = hub.register({
    name: "Chief",
    role: "coordinator",
    priority: 10,
  });
  clock = 1050;
  const architect = hub.register({
    name: "Architect",
    role: "coding",
    priority: 5,
  });
  clock = 1100;
  const coder = hub.register({ name: "Client Coder", role: "client" });

  assert.ok(chief.agentId);
  assert.ok(architect.agentId);
  assert.ok(coder.agentId);
  assert.notEqual(chief.agentId, architect.agentId);
  assert.notEqual(architect.agentId, coder.agentId);

  assert.equal(chief.color, AGENT_PALETTE[0]);
  assert.equal(architect.color, AGENT_PALETTE[1]);
  assert.equal(coder.color, AGENT_PALETTE[2]);
  assert.equal(chief.registeredAt, 1000);
  assert.equal(chief.lastSeenAt, 1000);

  // Re-registering same name updates lastSeenAt cleanly without duplicating.
  clock = 2000;
  const chiefRefresh = hub.register({
    name: "Chief",
    role: "lead-coordinator",
  });
  assert.equal(chiefRefresh.agentId, chief.agentId);
  assert.equal(chiefRefresh.registeredAt, 1000);
  assert.equal(chiefRefresh.lastSeenAt, 2000);
  assert.equal(chiefRefresh.role, "lead-coordinator");
  assert.equal(chiefRefresh.color, AGENT_PALETTE[0]);

  // Re-registering by existing agentId updates cleanly without duplicating.
  clock = 2500;
  const archRefresh = hub.register({
    agentId: architect.agentId,
    color: "#ffffff",
  });
  assert.equal(archRefresh.agentId, architect.agentId);
  assert.equal(archRefresh.name, "Architect");
  assert.equal(archRefresh.color, "#ffffff");
  assert.equal(archRefresh.lastSeenAt, 2500);

  // Heartbeat updates lastSeenAt; unknown agentId returns null.
  clock = 3000;
  const hb = hub.heartbeat(coder.agentId);
  assert.equal(hb.lastSeenAt, 3000);
  assert.equal(hub.heartbeat("missing-agent"), null);

  const listing = hub.list();
  assert.equal(listing.agents.length, 3);
  assert.equal(listing.activeLease, null);
  assert.equal(listing.queueDepth, 0);
  assert.deepEqual(listing.queue, []);
});

test("agent pruning is opt-in or uses generous configured idleTtlMs without pruning active agents", () => {
  let clock = 1000;
  const defaultHub = createAgentHub({ now: () => clock });
  defaultHub.register({ name: "StaleCandidate" });
  clock = 999_999_999;
  // Default hub does not prune aggressively.
  assert.equal(defaultHub.list().agents.length, 1);
  // Explicit prune removes stale agent.
  assert.equal(defaultHub.prune(60_000), 1);
  assert.equal(defaultHub.list().agents.length, 0);

  clock = 1000;
  const ttlHub = createAgentHub({ idleTtlMs: 5000, now: () => clock });
  const a = ttlHub.register({ name: "BotA" });
  const b = ttlHub.register({ name: "BotB" });
  clock = 7000;
  // BotA is touched via heartbeat, BotB is stale.
  ttlHub.heartbeat(a.agentId);
  const listed = ttlHub.list();
  assert.deepEqual(
    listed.agents.map((x) => x.agentId),
    [a.agentId],
  );
  assert.equal(ttlHub.get(b.agentId), null);
});

test("exclusive lease queue orders by priority then FIFO, wakes next on release, and returns 423 on timeout", async (t) => {
  const hub = createAgentHub();
  t.after(() => hub.destroy());

  const botA = hub.register({ name: "BotA", priority: 1 });
  const botB = hub.register({ name: "BotB", priority: 1 });
  const botC = hub.register({ name: "BotC", priority: 10 });
  const botD = hub.register({ name: "BotD", priority: 1 });

  const order = [];

  const grantA = await hub.acquireLease({
    agentId: botA.agentId,
    ttlMs: 5000,
    waitMs: 1000,
  });
  assert.equal(grantA.granted, true);
  assert.equal(grantA.extended, false);
  order.push("A");

  // Same holder extending its own lease succeeds immediately.
  const extendA = await hub.acquireLease({
    agentId: botA.agentId,
    ttlMs: 6000,
  });
  assert.equal(extendA.extended, true);

  // Bot B (p1), Bot C (p10), Bot D (p1) queue behind Bot A.
  const pB = hub
    .acquireLease({ agentId: botB.agentId, ttlMs: 5000, waitMs: 2000 })
    .then((res) => {
      order.push("B");
      return res;
    });
  const pC = hub
    .acquireLease({ agentId: botC.agentId, ttlMs: 5000, waitMs: 2000 })
    .then((res) => {
      order.push("C");
      return res;
    });
  const pD = hub
    .acquireLease({ agentId: botD.agentId, ttlMs: 5000, waitMs: 2000 })
    .then((res) => {
      order.push("D");
      return res;
    });

  const snapshot = hub.list();
  assert.equal(snapshot.queueDepth, 3);
  assert.deepEqual(
    snapshot.queue.map((q) => q.name),
    ["BotC", "BotB", "BotD"],
  );

  // Another agent timing out receives 423 Locked with holder and queueDepth.
  const botE = hub.register({ name: "BotE" });
  await assert.rejects(
    () => hub.acquireLease({ agentId: botE.agentId, waitMs: 25 }),
    (err) => {
      assert.equal(err.statusCode, 423);
      assert.equal(err.holder.agentId, botA.agentId);
      assert.equal(err.queueDepth, 3);
      return true;
    },
  );

  // Non-holder cannot release Bot A's lease.
  assert.throws(
    () => hub.releaseLease({ agentId: botB.agentId }),
    (err) => err.statusCode === 409,
  );

  // Release A -> C (priority 10) wakes first, then B (FIFO p1), then D (FIFO p1).
  const relA = hub.releaseLease({ agentId: botA.agentId });
  assert.equal(relA.released, true);
  assert.equal(relA.wokenAgentId, botC.agentId);
  await pC;

  hub.releaseLease({ agentId: botC.agentId });
  await pB;

  hub.releaseLease({ agentId: botB.agentId });
  await pD;

  hub.releaseLease({ agentId: botD.agentId });
  assert.deepEqual(order, ["A", "C", "B", "D"]);
  assert.equal(hub.list().activeLease, null);
});

test("lease TTL auto-expiry prevents deadlock and wakes queued waiter", async (t) => {
  const hub = createAgentHub();
  t.after(() => hub.destroy());

  const crashed = hub.register({ name: "CrashedBot" });
  const healthy = hub.register({ name: "HealthyBot" });

  await hub.acquireLease({ agentId: crashed.agentId, ttlMs: 40, waitMs: 500 });
  const waiting = hub.acquireLease({
    agentId: healthy.agentId,
    ttlMs: 1000,
    waitMs: 1000,
  });

  const granted = await waiting;
  assert.equal(granted.granted, true);
  assert.equal(granted.lease.agentId, healthy.agentId);
  hub.releaseLease({ agentId: healthy.agentId });
});

test("acquireTurn reuses explicit leases without releasing them and serializes transient turns", async (t) => {
  const hub = createAgentHub();
  t.after(() => hub.destroy());

  const bot = hub.register({ name: "Worker" });
  await hub.acquireLease({ agentId: bot.agentId, ttlMs: 5000 });

  const reusedTurn = await hub.acquireTurn({ agentId: bot.agentId });
  assert.equal(reusedTurn.reused, true);
  reusedTurn.release();
  // Explicit lease remains held.
  assert.equal(hub.list().activeLease.agentId, bot.agentId);
  hub.releaseLease({ agentId: bot.agentId });

  // Concurrent transient turns (including anonymous) serialize strictly.
  const events = [];
  const t1 = hub.acquireTurn().then(async (turn) => {
    assert.equal(turn.reused, false);
    events.push("start-1");
    await new Promise((r) => setTimeout(r, 30));
    events.push("end-1");
    turn.release();
  });
  const t2 = hub.acquireTurn().then(async (turn) => {
    assert.equal(turn.reused, false);
    events.push("start-2");
    events.push("end-2");
    turn.release();
  });

  await Promise.all([t1, t2]);
  assert.deepEqual(events, ["start-1", "end-1", "start-2", "end-2"]);
  assert.equal(hub.list().activeLease, null);
});

test("unregister releases active lease, rejects queued waiters for that agent, and drain aborts all", async (t) => {
  const hub = createAgentHub();
  t.after(() => hub.destroy());

  const a = hub.register({ name: "A" });
  const b = hub.register({ name: "B" });
  const c = hub.register({ name: "C" });

  await hub.acquireLease({ agentId: a.agentId, ttlMs: 5000 });
  const waitB = hub.acquireLease({ agentId: b.agentId, waitMs: 5000 });
  const waitC = hub.acquireLease({ agentId: c.agentId, waitMs: 5000 });

  // Unregistering B rejects B's waiter without disturbing A's lease or C's waiter.
  assert.equal(hub.unregister(b.agentId), true);
  await assert.rejects(() => waitB, /unregistered/i);

  // Unregistering A releases A's lease and wakes C.
  assert.equal(hub.unregister(a.agentId), true);
  const grantedC = await waitC;
  assert.equal(grantedC.lease.agentId, c.agentId);

  // Drain revokes C's active lease and rejects all queued waiters.
  const d = hub.register({ name: "D" });
  const waitD = hub.acquireLease({ agentId: d.agentId, waitMs: 5000 });
  const drained = hub.drain("Paused — you took over the mouse");
  assert.equal(drained.hadActiveLease, true);
  assert.equal(drained.drainedCount, 1);
  assert.equal(hub.list().activeLease, null);
  assert.equal(hub.list().queueDepth, 0);
  await assert.rejects(() => waitD, /Paused — you took over/);
});

test("transient turn renews past ttlMs until released so queued agents cannot overlap", async (t) => {
  const hub = createAgentHub();
  t.after(() => hub.destroy());

  const botA = hub.register({ name: "LongRunner" });
  const botB = hub.register({ name: "QueuedTurn" });
  const botC = hub.register({ name: "QueuedExplicit" });

  const turnA = await hub.acquireTurn({ agentId: botA.agentId, ttlMs: 40 });
  assert.equal(turnA.reused, false);

  let bAcquired = false;
  const waitB = hub
    .acquireTurn({ agentId: botB.agentId, ttlMs: 40, waitMs: 1000 })
    .then((turn) => {
      bAcquired = true;
      return turn;
    });

  // Hold turnA well past ttlMs (40ms -> 120ms); botB must stay queued.
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(bAcquired, false);
  const midLease = hub.list().activeLease;
  assert.equal(midLease.agentId, botA.agentId);
  assert.equal(midLease.leaseId, turnA.lease.leaseId);
  assert.ok(midLease.expiresAt > turnA.lease.expiresAt);

  // Releasing turnA wakes botB, whose woken transient turn also renews past ttlMs.
  const relA = turnA.release();
  assert.equal(relA.released, true);
  assert.equal(relA.wokenAgentId, botB.agentId);
  const turnB = await waitB;
  assert.equal(bAcquired, true);

  let cAcquired = false;
  const waitC = hub
    .acquireLease({ agentId: botC.agentId, ttlMs: 1000, waitMs: 1000 })
    .then((grant) => {
      cAcquired = true;
      return grant;
    });

  await new Promise((r) => setTimeout(r, 100));
  assert.equal(cAcquired, false);
  assert.equal(hub.list().activeLease.agentId, botB.agentId);

  const relB = turnB.release();
  assert.equal(relB.released, true);
  assert.equal(relB.wokenAgentId, botC.agentId);
  const grantC = await waitC;
  assert.equal(grantC.lease.agentId, botC.agentId);
  hub.releaseLease({ agentId: botC.agentId });
});

test("drain and unregister stop transient turn renewal without resurrecting cleared leases", async (t) => {
  const hub = createAgentHub();
  t.after(() => hub.destroy());

  const botA = hub.register({ name: "DrainedBot" });
  const turnA = await hub.acquireTurn({ agentId: botA.agentId, ttlMs: 30 });
  await new Promise((r) => setTimeout(r, 40));

  const drained = hub.drain("Stopped");
  assert.equal(drained.hadActiveLease, true);
  assert.equal(hub.list().activeLease, null);

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(hub.list().activeLease, null);
  assert.deepEqual(turnA.release(), { released: false, wokenAgentId: null });

  const botB = hub.register({ name: "UnregisteredBot" });
  const turnB = await hub.acquireTurn({ agentId: botB.agentId, ttlMs: 30 });
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(hub.unregister(botB.agentId), true);
  assert.equal(hub.list().activeLease, null);

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(hub.list().activeLease, null);
  assert.deepEqual(turnB.release(), { released: false, wokenAgentId: null });
});
