const DEFAULT_ESCAPE_WINDOW_MS = 600;
const DEFAULT_MOUSE_THRESHOLD_PX = 20;
const DEFAULT_SYNTHETIC_GRACE_MS = 120;
const DEFAULT_POLL_INTERVAL_MS = 60;
const DOUBLE_ESC_KILL_REASON = "Killed · Double-Esc kill switch";
const MOUSE_OVERRIDE_REASON = "Paused — you took over the mouse";

/**
 * Create an OS-level safety gate that handles double-Esc hard kill,
 * physical mouse-override pause during execution, and action assertions.
 */
function createSafetyGate(options = {}) {
  const {
    escapeWindowMs = DEFAULT_ESCAPE_WINDOW_MS,
    mouseThresholdPx = DEFAULT_MOUSE_THRESHOLD_PX,
    syntheticGraceMs = DEFAULT_SYNTHETIC_GRACE_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    getCursor,
    onKill,
    onMousePause,
  } = options;

  let controller = new AbortController();
  let killed = false;
  let paused = false;
  let reason = "";
  let executing = false;
  let anchor = null;
  let lastSyntheticAt = null;
  let lastEscapeAt = null;
  let syntheticDepth = 0;
  let pollTimer = null;
  let polling = false;

  const copyPoint = (point) =>
    point && Number.isFinite(point.x) && Number.isFinite(point.y)
      ? { x: point.x, y: point.y }
      : null;

  const listeners = new Set();

  function notify(event) {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // Safety listeners must not interrupt gate shutdown.
      }
    }
  }

  function stopExecution() {
    executing = false;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function abortWith(message) {
    if (!controller.signal.aborted) controller.abort(Error(message));
  }

  function beginRun() {
    stopExecution();
    killed = false;
    paused = false;
    reason = "";
    anchor = null;
    lastSyntheticAt = null;
    lastEscapeAt = null;
    syntheticDepth = 0;
    controller = new AbortController();
  }

  function pressEscape(now = Date.now()) {
    if (killed) return { level: "hard", killed: true };
    const withinWindow =
      lastEscapeAt !== null &&
      now >= lastEscapeAt &&
      now - lastEscapeAt <= escapeWindowMs;
    if (withinWindow) {
      killed = true;
      reason = DOUBLE_ESC_KILL_REASON;
      lastEscapeAt = now;
      stopExecution();
      abortWith(DOUBLE_ESC_KILL_REASON);
      onKill?.();
      notify({ type: "kill", reason: DOUBLE_ESC_KILL_REASON });
      return { level: "hard", killed: true };
    }
    lastEscapeAt = now;
    return { level: "soft", killed: false };
  }

  function recordSyntheticMove(point, now = Date.now()) {
    lastSyntheticAt = now;
    const next = copyPoint(point);
    if (next) anchor = next;
  }

  function beginSyntheticMove() {
    syntheticDepth++;
  }

  function endSyntheticMove(point, now = Date.now()) {
    if (syntheticDepth > 0) syntheticDepth--;
    recordSyntheticMove(point, now);
  }

  function sampleCursor(point, now = Date.now()) {
    const next = copyPoint(point);
    if (!next || killed || paused) return false;
    if (
      syntheticDepth > 0 ||
      (lastSyntheticAt !== null && now - lastSyntheticAt <= syntheticGraceMs)
    ) {
      anchor = next;
      return false;
    }
    if (!anchor) {
      anchor = next;
      return false;
    }
    const distance = Math.hypot(next.x - anchor.x, next.y - anchor.y);
    if (distance > mouseThresholdPx) {
      paused = true;
      reason = MOUSE_OVERRIDE_REASON;
      stopExecution();
      abortWith(reason);
      onMousePause?.(reason);
      notify({ type: "pause", reason });
      return true;
    }
    return false;
  }

  function startExecution(initialCursor, now = Date.now()) {
    stopExecution();
    if (killed || paused) return;
    executing = true;
    anchor = copyPoint(initialCursor);
    if (typeof getCursor !== "function") return;
    pollTimer = setInterval(async () => {
      if (polling || !executing || killed || paused) return;
      polling = true;
      try {
        const point = await getCursor();
        if (!executing || killed || paused) return;
        sampleCursor(point, Date.now());
      } catch {
        // Cursor reads can fail transiently during display transitions.
      } finally {
        polling = false;
      }
    }, pollIntervalMs);
    pollTimer.unref?.();
  }

  function assertAllowed() {
    if (killed) throw Error(DOUBLE_ESC_KILL_REASON);
    if (paused) throw Error(reason || MOUSE_OVERRIDE_REASON);
  }

  function isBlocked() {
    return killed || paused;
  }

  function state() {
    return {
      killed,
      paused,
      executing,
      reason,
      anchor: anchor ? { ...anchor } : null,
      lastSyntheticAt,
      lastEscapeAt,
      syntheticDepth,
      signal: controller.signal,
    };
  }

  return {
    get signal() {
      return controller.signal;
    },
    beginRun,
    pressEscape,
    startExecution,
    stopExecution,
    recordSyntheticMove,
    beginSyntheticMove,
    endSyntheticMove,
    sampleCursor,
    assertAllowed,
    isBlocked,
    state,
    subscribe(listener) {
      if (typeof listener !== "function") return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

module.exports = {
  createSafetyGate,
  DEFAULT_ESCAPE_WINDOW_MS,
  DEFAULT_MOUSE_THRESHOLD_PX,
  DEFAULT_SYNTHETIC_GRACE_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DOUBLE_ESC_KILL_REASON,
  MOUSE_OVERRIDE_REASON,
};
