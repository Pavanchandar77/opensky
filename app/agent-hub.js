const crypto = require("node:crypto");

const ANONYMOUS_AGENT_ID = "anonymous";
const DEFAULT_LEASE_TTL_MS = 30000;
const DEFAULT_LEASE_WAIT_MS = 15000;

// Crisp hex colors accepted by annotations.js and overlay.js.
const AGENT_PALETTE = Object.freeze([
  "#268bff",
  "#4fe0b0",
  "#ffc861",
  "#ff8d85",
  "#a78bfa",
  "#38bdf8",
  "#f472b6",
  "#fb923c",
]);

function copyAgent(agent) {
  return {
    agentId: agent.agentId,
    name: agent.name,
    role: agent.role,
    color: agent.color,
    capabilities: [...(agent.capabilities || [])],
    priority: agent.priority,
    registeredAt: agent.registeredAt,
    lastSeenAt: agent.lastSeenAt,
  };
}

function copyLease(lease) {
  return {
    agentId: lease.agentId,
    leaseId: lease.leaseId,
    name: lease.name,
    color: lease.color,
    acquiredAt: lease.acquiredAt,
    expiresAt: lease.expiresAt,
    ttlMs: lease.ttlMs,
    explicit: lease.explicit,
  };
}

function makeError(message, statusCode, extra = {}) {
  const err = Error(message);
  err.statusCode = statusCode;
  Object.assign(err, extra);
  return err;
}

/**
 * Create a multi-agent registry and exclusive GUI lease queue.
 */
function createAgentHub(options = {}) {
  const {
    idleTtlMs = null,
    defaultLeaseTtlMs = DEFAULT_LEASE_TTL_MS,
    defaultWaitMs = DEFAULT_LEASE_WAIT_MS,
    now = () => Date.now(),
  } = options;

  const agents = new Map();
  const queue = [];
  let activeLease = null;
  let leaseTimer = null;
  let queueSeq = 0;
  let colorSeq = 0;
  const listeners = new Set();

  function emitLeaseChanged(reason) {
    if (listeners.size === 0) return;
    const event = {
      type: "lease:changed",
      activeLease: activeLease ? copyLease(activeLease) : null,
      queueDepth: queue.length,
      reason,
    };
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // Lease listeners must not interrupt hub operations.
      }
    }
  }

  function subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function pickColor() {
    const used = new Set();
    for (const agent of agents.values()) {
      if (agent.color) used.add(agent.color.toLowerCase());
    }
    for (const color of AGENT_PALETTE) {
      if (!used.has(color.toLowerCase())) return color;
    }
    const chosen = AGENT_PALETTE[colorSeq % AGENT_PALETTE.length];
    colorSeq++;
    return chosen;
  }

  function newAgentId() {
    let id;
    do {
      id = `agent-${crypto.randomUUID().slice(0, 8)}`;
    } while (agents.has(id));
    return id;
  }

  function findByName(name) {
    for (const agent of agents.values()) {
      if (agent.name === name) return agent;
    }
    return null;
  }

  function touchAgent(agentId, timestamp = now()) {
    const agent = agents.get(agentId);
    if (agent) agent.lastSeenAt = timestamp;
    return agent;
  }

  function validateTtl(ttlMs) {
    const resolved =
      ttlMs === undefined || ttlMs === null ? defaultLeaseTtlMs : ttlMs;
    if (
      typeof resolved !== "number" ||
      !Number.isFinite(resolved) ||
      resolved <= 0
    ) {
      throw makeError("ttlMs must be a positive number.", 400);
    }
    return resolved;
  }

  function validateWait(waitMs) {
    const resolved =
      waitMs === undefined || waitMs === null ? defaultWaitMs : waitMs;
    if (
      typeof resolved !== "number" ||
      !Number.isFinite(resolved) ||
      resolved < 0
    ) {
      throw makeError("waitMs must be a non-negative number.", 400);
    }
    return resolved;
  }

  function clearLeaseTimer() {
    if (leaseTimer) {
      clearTimeout(leaseTimer);
      leaseTimer = null;
    }
  }

  function scheduleLeaseExpiry(leaseId, ttlMs) {
    clearLeaseTimer();
    leaseTimer = setTimeout(() => {
      if (
        !activeLease ||
        activeLease.leaseId !== leaseId ||
        !activeLease.explicit
      ) {
        return;
      }
      activeLease = null;
      leaseTimer = null;
      emitLeaseChanged("expiry");
      wakeNext();
    }, ttlMs);
    leaseTimer.unref?.();
  }

  function scheduleTurnRenewal(leaseId, ttlMs) {
    clearLeaseTimer();
    const intervalMs = Math.min(Math.max(1, Math.floor(ttlMs / 2)), 0x7fffffff);
    const scheduleNext = () => {
      leaseTimer = setTimeout(() => {
        if (
          !activeLease ||
          activeLease.leaseId !== leaseId ||
          activeLease.explicit
        ) {
          return;
        }
        const timestamp = now();
        touchAgent(activeLease.agentId, timestamp);
        activeLease.expiresAt = timestamp + activeLease.ttlMs;
        scheduleNext();
      }, intervalMs);
      leaseTimer.unref?.();
    };
    scheduleNext();
  }

  function grantLease({ agentId, ttlMs, explicit, timestamp = now() }) {
    const agent = touchAgent(agentId, timestamp);
    const leaseId = crypto.randomUUID();
    activeLease = {
      agentId,
      leaseId,
      name: agent?.name || agentId,
      color: agent?.color || null,
      acquiredAt: timestamp,
      expiresAt: timestamp + ttlMs,
      ttlMs,
      explicit: !!explicit,
    };
    if (activeLease.explicit) {
      scheduleLeaseExpiry(leaseId, ttlMs);
    } else {
      scheduleTurnRenewal(leaseId, ttlMs);
    }
    emitLeaseChanged("grant");
    return copyLease(activeLease);
  }

  function wakeNext() {
    if (activeLease || queue.length === 0) return null;
    const next = queue.shift();
    if (next.timer) {
      clearTimeout(next.timer);
      next.timer = null;
    }
    const lease = grantLease({
      agentId: next.agentId,
      ttlMs: next.ttlMs,
      explicit: next.explicit,
    });
    next.resolve({ granted: true, extended: false, lease });
    return next.agentId;
  }

  function expireIfDue(timestamp = now()) {
    if (
      activeLease &&
      activeLease.explicit &&
      timestamp >= activeLease.expiresAt
    ) {
      clearLeaseTimer();
      activeLease = null;
      emitLeaseChanged("expiry");
      wakeNext();
    }
  }

  function insertWaiter(entry) {
    let idx = queue.length;
    for (let i = 0; i < queue.length; i++) {
      if (entry.priority > queue[i].priority) {
        idx = i;
        break;
      }
    }
    queue.splice(idx, 0, entry);
  }

  function enqueueWaiter({ agentId, ttlMs, waitMs, priority, explicit }) {
    const timestamp = now();
    if (waitMs === 0) {
      return Promise.reject(
        makeError("GUI lease is locked.", 423, {
          holder: activeLease ? copyLease(activeLease) : null,
          queueDepth: queue.length,
        }),
      );
    }

    const agent = agents.get(agentId);
    const resolvedPriority =
      priority !== undefined && priority !== null
        ? priority
        : (agent?.priority ?? 0);

    return new Promise((resolve, reject) => {
      const entry = {
        agentId,
        name: agent?.name || agentId,
        priority: resolvedPriority,
        ttlMs,
        explicit: !!explicit,
        enqueuedAt: timestamp,
        seq: ++queueSeq,
        resolve,
        reject,
        timer: null,
      };
      entry.timer = setTimeout(() => {
        const index = queue.indexOf(entry);
        if (index !== -1) queue.splice(index, 1);
        entry.timer = null;
        reject(
          makeError("Timed out waiting for GUI lease.", 423, {
            holder: activeLease ? copyLease(activeLease) : null,
            queueDepth: queue.length,
          }),
        );
      }, waitMs);
      entry.timer.unref?.();
      insertWaiter(entry);
    });
  }

  function register(input = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw makeError("Expected an agent registration object.", 400);
    }
    const { name, role, color, priority, agentId, capabilities } = input;
    if (agentId != null && typeof agentId !== "string") {
      throw makeError("agentId must be a string.", 400);
    }
    if (name != null && typeof name !== "string") {
      throw makeError("name must be a string.", 400);
    }
    if (role != null && typeof role !== "string") {
      throw makeError("role must be a string.", 400);
    }
    if (color != null && typeof color !== "string") {
      throw makeError("color must be a string.", 400);
    }
    if (
      priority != null &&
      (typeof priority !== "number" || !Number.isFinite(priority))
    ) {
      throw makeError("priority must be a finite number.", 400);
    }

    let cleanCapabilities;
    if (capabilities != null) {
      const list =
        typeof capabilities === "string"
          ? capabilities.split(",")
          : capabilities;
      if (!Array.isArray(list) || list.some((cap) => typeof cap !== "string")) {
        throw makeError(
          "capabilities must be an array of strings or a comma-separated string.",
          400,
        );
      }
      cleanCapabilities = [
        ...new Set(list.map((cap) => cap.trim()).filter(Boolean)),
      ];
    }
    const cleanId = typeof agentId === "string" ? agentId.trim() : "";
    const cleanName = typeof name === "string" ? name.trim() : "";
    const cleanRole = typeof role === "string" ? role.trim() : undefined;
    const cleanColor =
      typeof color === "string" && color.trim() ? color.trim() : undefined;
    const timestamp = now();

    let existing = cleanId ? agents.get(cleanId) : null;
    if (!existing && cleanName) {
      existing = findByName(cleanName);
    }

    if (existing) {
      existing.lastSeenAt = timestamp;
      if (cleanName) existing.name = cleanName;
      if (cleanRole !== undefined) existing.role = cleanRole;
      if (cleanCapabilities !== undefined)
        existing.capabilities = cleanCapabilities;
      if (cleanColor !== undefined) existing.color = cleanColor;
      if (priority != null) existing.priority = priority;
      if (activeLease && activeLease.agentId === existing.agentId) {
        activeLease.name = existing.name;
        activeLease.color = existing.color;
      }
      return copyAgent(existing);
    }

    const id = cleanId || newAgentId();
    const record = {
      agentId: id,
      name: cleanName || id,
      role: cleanRole ?? "",
      capabilities: cleanCapabilities ?? [],
      color: cleanColor || pickColor(),
      priority: priority ?? 0,
      registeredAt: timestamp,
      lastSeenAt: timestamp,
    };
    agents.set(id, record);
    return copyAgent(record);
  }

  function unregister(agentId) {
    if (typeof agentId !== "string" || !agentId.trim()) return false;
    const id = agentId.trim();
    const existed = agents.delete(id);

    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].agentId === id) {
        const [removed] = queue.splice(i, 1);
        if (removed.timer) {
          clearTimeout(removed.timer);
          removed.timer = null;
        }
        removed.reject(makeError("Agent unregistered.", 410));
      }
    }

    if (activeLease && activeLease.agentId === id) {
      clearLeaseTimer();
      activeLease = null;
      emitLeaseChanged("unregister");
      wakeNext();
    }

    return existed;
  }

  function get(agentId) {
    if (typeof agentId !== "string" || !agentId.trim()) return null;
    const found = agents.get(agentId.trim());
    return found ? copyAgent(found) : null;
  }

  function heartbeat(agentId) {
    if (typeof agentId !== "string" || !agentId.trim()) return null;
    const agent = touchAgent(agentId.trim());
    return agent ? copyAgent(agent) : null;
  }

  function prune(maxIdleMs = idleTtlMs) {
    if (
      typeof maxIdleMs !== "number" ||
      !Number.isFinite(maxIdleMs) ||
      maxIdleMs < 0
    ) {
      return 0;
    }
    const timestamp = now();
    let removed = 0;
    for (const [id, agent] of agents.entries()) {
      if (activeLease?.agentId === id) continue;
      if (queue.some((entry) => entry.agentId === id)) continue;
      if (timestamp - agent.lastSeenAt > maxIdleMs) {
        agents.delete(id);
        removed++;
      }
    }
    return removed;
  }

  function list({ prune: shouldPrune = false, maxIdleMs } = {}) {
    expireIfDue();
    if (shouldPrune) {
      prune(maxIdleMs ?? idleTtlMs);
    } else if (
      typeof idleTtlMs === "number" &&
      Number.isFinite(idleTtlMs) &&
      idleTtlMs > 0
    ) {
      prune(idleTtlMs);
    }

    return {
      agents: [...agents.values()].map(copyAgent),
      activeLease: activeLease ? copyLease(activeLease) : null,
      queueDepth: queue.length,
      queue: queue.map((entry) => ({
        agentId: entry.agentId,
        name: entry.name,
        priority: entry.priority,
        enqueuedAt: entry.enqueuedAt,
      })),
    };
  }

  function acquireLease({ agentId, ttlMs, waitMs, priority } = {}) {
    if (typeof agentId !== "string" || !agentId.trim()) {
      return Promise.reject(makeError("agentId is required.", 400));
    }
    if (
      priority != null &&
      (typeof priority !== "number" || !Number.isFinite(priority))
    ) {
      return Promise.reject(
        makeError("priority must be a finite number.", 400),
      );
    }
    const id = agentId.trim();
    let resolvedTtl;
    let resolvedWait;
    try {
      resolvedTtl = validateTtl(ttlMs);
      resolvedWait = validateWait(waitMs);
    } catch (err) {
      return Promise.reject(err);
    }

    const timestamp = now();
    expireIfDue(timestamp);

    if (!activeLease) {
      const lease = grantLease({
        agentId: id,
        ttlMs: resolvedTtl,
        explicit: true,
        timestamp,
      });
      return Promise.resolve({ granted: true, extended: false, lease });
    }

    if (activeLease.agentId === id) {
      touchAgent(id, timestamp);
      activeLease.ttlMs = resolvedTtl;
      activeLease.expiresAt = timestamp + resolvedTtl;
      activeLease.explicit = true;
      scheduleLeaseExpiry(activeLease.leaseId, resolvedTtl);
      return Promise.resolve({
        granted: true,
        extended: true,
        lease: copyLease(activeLease),
      });
    }

    return enqueueWaiter({
      agentId: id,
      ttlMs: resolvedTtl,
      waitMs: resolvedWait,
      priority,
      explicit: true,
    });
  }

  function releaseLease({ agentId, leaseId } = {}) {
    if (typeof agentId !== "string" || !agentId.trim()) {
      throw makeError("agentId is required.", 400);
    }
    const id = agentId.trim();
    expireIfDue();

    if (!activeLease) {
      return { released: false, wokenAgentId: null };
    }
    if (leaseId && activeLease.leaseId !== leaseId) {
      return { released: false, wokenAgentId: null };
    }
    if (activeLease.agentId !== id) {
      throw makeError("Lease is held by another agent.", 409, {
        holder: copyLease(activeLease),
      });
    }

    clearLeaseTimer();
    activeLease = null;
    touchAgent(id);
    emitLeaseChanged("release");
    const wokenAgentId = wakeNext();
    return { released: true, wokenAgentId };
  }

  async function acquireTurn({
    agentId = ANONYMOUS_AGENT_ID,
    ttlMs,
    waitMs,
    priority,
  } = {}) {
    const id =
      typeof agentId === "string" && agentId.trim()
        ? agentId.trim()
        : ANONYMOUS_AGENT_ID;
    const resolvedTtl = validateTtl(ttlMs);
    const resolvedWait = validateWait(waitMs);
    const timestamp = now();
    expireIfDue(timestamp);

    if (
      activeLease &&
      activeLease.agentId === id &&
      activeLease.explicit === true
    ) {
      touchAgent(id, timestamp);
      return {
        reused: true,
        lease: copyLease(activeLease),
        release: () => ({ released: false, wokenAgentId: null }),
      };
    }

    let grant;
    if (!activeLease) {
      const lease = grantLease({
        agentId: id,
        ttlMs: resolvedTtl,
        explicit: false,
        timestamp,
      });
      grant = { granted: true, extended: false, lease };
    } else {
      grant = await enqueueWaiter({
        agentId: id,
        ttlMs: resolvedTtl,
        waitMs: resolvedWait,
        priority,
        explicit: false,
      });
    }

    return {
      reused: false,
      lease: grant.lease,
      release: () =>
        releaseLease({ agentId: id, leaseId: grant.lease.leaseId }),
    };
  }

  function drain(reason = "Stopped") {
    const hadActiveLease = !!activeLease;
    clearLeaseTimer();
    activeLease = null;

    const drained = queue.splice(0, queue.length);
    for (const entry of drained) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      entry.reject(makeError(reason, 409, { aborted: true }));
    }

    if (hadActiveLease) {
      emitLeaseChanged("drain");
    }

    return { hadActiveLease, drainedCount: drained.length };
  }

  function destroy() {
    return drain("Bridge closed.");
  }

  return {
    register,
    unregister,
    get,
    heartbeat,
    prune,
    list,
    acquireLease,
    releaseLease,
    acquireTurn,
    drain,
    destroy,
    subscribe,
  };
}

module.exports = {
  createAgentHub,
  AGENT_PALETTE,
  ANONYMOUS_AGENT_ID,
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_LEASE_WAIT_MS,
};
