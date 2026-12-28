const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createSafetyGate,
  DEFAULT_ESCAPE_WINDOW_MS,
  DEFAULT_MOUSE_THRESHOLD_PX,
  DEFAULT_SYNTHETIC_GRACE_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DOUBLE_ESC_KILL_REASON,
  MOUSE_OVERRIDE_REASON,
} = require("../app/safety-gate");

test("safety gate exports expected defaults", () => {
  assert.equal(DEFAULT_ESCAPE_WINDOW_MS, 600);
  assert.equal(DEFAULT_MOUSE_THRESHOLD_PX, 20);
  assert.equal(DEFAULT_SYNTHETIC_GRACE_MS, 120);
  assert.equal(DEFAULT_POLL_INTERVAL_MS, 60);
});

test("double-Esc within escapeWindowMs triggers hard kill switch and aborts", () => {
  let kills = 0;
  const gate = createSafetyGate({
    escapeWindowMs: 600,
    onKill: () => kills++,
  });

  const firstSignal = gate.signal;
  assert.equal(firstSignal.aborted, false);

  const first = gate.pressEscape(1000);
  assert.deepEqual(first, { level: "soft", killed: false });
  assert.equal(kills, 0);
  assert.equal(gate.isBlocked(), false);
  gate.assertAllowed();

  const second = gate.pressEscape(1599);
  assert.deepEqual(second, { level: "hard", killed: true });
  assert.equal(kills, 1);
  assert.equal(firstSignal.aborted, true);
  assert.equal(gate.isBlocked(), true);
  assert.equal(gate.state().killed, true);
  assert.throws(() => gate.assertAllowed(), {
    message: DOUBLE_ESC_KILL_REASON,
  });

  // Subsequent Esc presses stay killed without firing onKill repeatedly.
  assert.deepEqual(gate.pressEscape(1700), { level: "hard", killed: true });
  assert.equal(kills, 1);
});

test("Esc presses outside escapeWindowMs stay soft until a quick pair arrives", () => {
  let kills = 0;
  const gate = createSafetyGate({
    escapeWindowMs: 600,
    onKill: () => kills++,
  });

  assert.deepEqual(gate.pressEscape(1000), { level: "soft", killed: false });
  assert.deepEqual(gate.pressEscape(1601), { level: "soft", killed: false });
  assert.equal(kills, 0);
  assert.equal(gate.isBlocked(), false);

  assert.deepEqual(gate.pressEscape(2202), { level: "soft", killed: false });
  assert.equal(kills, 0);

  assert.deepEqual(gate.pressEscape(2500), { level: "hard", killed: true });
  assert.equal(kills, 1);
});

test("mouse override pauses immediately beyond threshold and respects synthetic grace", () => {
  const pauses = [];
  const gate = createSafetyGate({
    mouseThresholdPx: 20,
    syntheticGraceMs: 120,
    onMousePause: (reason) => pauses.push(reason),
  });

  const signal = gate.signal;
  gate.startExecution({ x: 100, y: 100 }, 1000);

  // Within threshold (Euclidean sqrt(12^2 + 16^2) = 20): allowed.
  assert.equal(gate.sampleCursor({ x: 112, y: 116 }, 1050), false);
  assert.equal(gate.isBlocked(), false);

  // Synthetic move updates anchor and suppresses false positives within 120ms.
  gate.recordSyntheticMove({ x: 600, y: 400 }, 1100);
  assert.equal(gate.sampleCursor({ x: 800, y: 700 }, 1220), false);
  assert.equal(gate.isBlocked(), false);
  assert.deepEqual(gate.state().anchor, { x: 800, y: 700 });

  // After grace window expires, movement > 20px triggers instant pause.
  assert.equal(gate.sampleCursor({ x: 825, y: 700 }, 1341), true);
  assert.equal(signal.aborted, true);
  assert.equal(gate.isBlocked(), true);
  assert.deepEqual(pauses, [MOUSE_OVERRIDE_REASON]);
  assert.equal(gate.state().paused, true);
  assert.equal(gate.state().reason, MOUSE_OVERRIDE_REASON);
  assert.throws(() => gate.assertAllowed(), {
    message: MOUSE_OVERRIDE_REASON,
  });

  gate.stopExecution();
});

test("startExecution polls getCursor and pauses on physical mouse override", async () => {
  let cursor = { x: 200, y: 200 };
  const pauses = [];
  const gate = createSafetyGate({
    pollIntervalMs: 15,
    mouseThresholdPx: 20,
    getCursor: () => cursor,
    onMousePause: (reason) => pauses.push(reason),
  });

  gate.startExecution(cursor);
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(gate.isBlocked(), false);

  cursor = { x: 260, y: 200 };
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(gate.isBlocked(), true);
  assert.deepEqual(pauses, [MOUSE_OVERRIDE_REASON]);
  assert.equal(gate.state().executing, false);
  gate.stopExecution();
});

test("beginRun clears killed/paused state and creates a fresh AbortController", () => {
  const gate = createSafetyGate();
  gate.pressEscape(100);
  gate.pressEscape(200);
  assert.equal(gate.isBlocked(), true);
  const killedSignal = gate.signal;
  assert.equal(killedSignal.aborted, true);

  gate.beginRun();
  assert.equal(gate.isBlocked(), false);
  assert.equal(gate.state().killed, false);
  assert.equal(gate.state().paused, false);
  assert.equal(gate.state().reason, "");
  assert.notEqual(gate.signal, killedSignal);
  assert.equal(gate.signal.aborted, false);
  gate.assertAllowed();

  // Previous escape timestamp was cleared too.
  assert.deepEqual(gate.pressEscape(250), { level: "soft", killed: false });
});

test("in-flight synthetic borrow suppresses false pause past grace window and resumes detection after endSyntheticMove", () => {
  const pauses = [];
  const gate = createSafetyGate({
    mouseThresholdPx: 20,
    syntheticGraceMs: 120,
    onMousePause: (reason) => pauses.push(reason),
  });

  gate.startExecution({ x: 100, y: 100 }, 1000);
  gate.beginSyntheticMove();
  assert.equal(gate.state().syntheticDepth, 1);

  // Far jumps well past the 120ms grace window must update anchor and not pause.
  assert.equal(gate.sampleCursor({ x: 900, y: 700 }, 1180), false);
  assert.deepEqual(gate.state().anchor, { x: 900, y: 700 });
  assert.equal(gate.sampleCursor({ x: 950, y: 720 }, 1350), false);
  assert.deepEqual(gate.state().anchor, { x: 950, y: 720 });
  assert.equal(gate.isBlocked(), false);

  // Ending the synthetic borrow records returned home position and restarts grace window.
  gate.endSyntheticMove({ x: 100, y: 100 }, 1400);
  assert.equal(gate.state().syntheticDepth, 0);
  assert.deepEqual(gate.state().anchor, { x: 100, y: 100 });

  // A sample within the restarted grace window does not pause even if it sees a jump.
  assert.equal(gate.sampleCursor({ x: 140, y: 100 }, 1480), false);
  assert.deepEqual(gate.state().anchor, { x: 140, y: 100 });
  assert.equal(gate.isBlocked(), false);

  // After the grace window expires, a real user move beyond threshold pauses.
  assert.equal(gate.sampleCursor({ x: 170, y: 100 }, 1521), true);
  assert.equal(gate.isBlocked(), true);
  assert.deepEqual(pauses, [MOUSE_OVERRIDE_REASON]);
  gate.stopExecution();
});

test("endSyntheticMove without a point restarts grace window for return-to-home sample", () => {
  const gate = createSafetyGate({
    mouseThresholdPx: 20,
    syntheticGraceMs: 120,
  });

  gate.startExecution({ x: 100, y: 100 }, 1000);
  gate.beginSyntheticMove();
  assert.equal(gate.sampleCursor({ x: 850, y: 600 }, 1250), false);
  gate.endSyntheticMove(null, 1300);

  // Return-to-home cursor observed on the next poll within grace window is accepted.
  assert.equal(gate.sampleCursor({ x: 100, y: 100 }, 1360), false);
  assert.deepEqual(gate.state().anchor, { x: 100, y: 100 });
  assert.equal(gate.isBlocked(), false);

  // Later user movement outside grace window still triggers pause.
  assert.equal(gate.sampleCursor({ x: 125, y: 100 }, 1421), true);
  assert.equal(gate.isBlocked(), true);
  gate.stopExecution();
});

test("nested beginSyntheticMove/endSyntheticMove and beginRun depth reset are safe", () => {
  const gate = createSafetyGate({
    mouseThresholdPx: 20,
    syntheticGraceMs: 120,
  });

  gate.startExecution({ x: 50, y: 50 }, 1000);
  gate.beginSyntheticMove();
  gate.beginSyntheticMove();
  assert.equal(gate.state().syntheticDepth, 2);

  // Inner end leaves outer synthetic operation in flight.
  gate.endSyntheticMove({ x: 400, y: 400 }, 1050);
  assert.equal(gate.state().syntheticDepth, 1);

  // Even after grace window from inner end, outer borrow still prevents false pause.
  assert.equal(gate.sampleCursor({ x: 700, y: 500 }, 1300), false);
  assert.equal(gate.isBlocked(), false);

  // Outer end returns to 0.
  gate.endSyntheticMove({ x: 50, y: 50 }, 1350);
  assert.equal(gate.state().syntheticDepth, 0);

  // Extra endSyntheticMove does not underflow depth below 0.
  gate.endSyntheticMove({ x: 50, y: 50 }, 1360);
  assert.equal(gate.state().syntheticDepth, 0);

  // Real user move after grace window still pauses.
  assert.equal(gate.sampleCursor({ x: 80, y: 50 }, 1481), true);
  assert.equal(gate.isBlocked(), true);

  // beginRun clears any remaining syntheticDepth.
  gate.beginSyntheticMove();
  assert.equal(gate.state().syntheticDepth, 1);
  gate.beginRun();
  assert.equal(gate.state().syntheticDepth, 0);
  gate.stopExecution();
});

test("long polled synthetic borrow (>120ms) does not false-pause, but later user move pauses", async () => {
  let cursor = { x: 100, y: 100 };
  const pauses = [];
  const gate = createSafetyGate({
    pollIntervalMs: 15,
    mouseThresholdPx: 20,
    syntheticGraceMs: 40,
    getCursor: () => cursor,
    onMousePause: (reason) => pauses.push(reason),
  });

  gate.startExecution(cursor);
  gate.beginSyntheticMove();
  cursor = { x: 800, y: 600 };
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(gate.isBlocked(), false);

  cursor = { x: 100, y: 100 };
  gate.endSyntheticMove(cursor);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(gate.isBlocked(), false);

  cursor = { x: 150, y: 100 };
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(gate.isBlocked(), true);
  assert.deepEqual(pauses, [MOUSE_OVERRIDE_REASON]);
  gate.stopExecution();
});
