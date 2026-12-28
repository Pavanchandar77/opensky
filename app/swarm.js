const DEFAULT_MESSAGE_LIMIT = 500;
const DEFAULT_EVENT_LIMIT = 500;
const DEFAULT_READ_LIMIT = 100;
const MAX_READ_LIMIT = 500;
const VALID_TASK_STATUSES = new Set([
  "pending",
  "ready",
  "in_progress",
  "done",
  "failed",
  "cancelled",
]);
const NON_TERMINAL_STATUSES = new Set(["pending", "ready", "in_progress"]);
const SAFE_KEY_RE = /^[A-Za-z0-9._:/-]+$/;

const SYNONYM_GROUPS = [
  [
    "model",
    "modeling",
    "modeller",
    "modeler",
    "geometry",
    "mesh",
    "3d",
    "sculpt",
    "blender",
  ],
  [
    "material",
    "materials",
    "texture",
    "textures",
    "texturing",
    "shader",
    "shaders",
    "shading",
    "lighting",
    "light",
    "lookdev",
    "render",
    "rendering",
  ],
  [
    "qa",
    "review",
    "reviewer",
    "test",
    "tester",
    "testing",
    "check",
    "checker",
    "verify",
    "verifier",
    "verification",
    "audit",
    "inspect",
    "inspector",
    "validate",
  ],
  [
    "plan",
    "planner",
    "planning",
    "lead",
    "leader",
    "coordinator",
    "coordinate",
    "orchestrator",
    "orchestrate",
    "architect",
    "manager",
    "chief",
  ],
  [
    "code",
    "coder",
    "coding",
    "dev",
    "developer",
    "engineer",
    "programming",
    "programmer",
    "script",
    "scripting",
    "implement",
  ],
];

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "by",
  "for",
  "from",
  "in",
  "into",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

const WORD_TO_GROUPS = (() => {
  const map = new Map();
  SYNONYM_GROUPS.forEach((group, groupIndex) => {
    for (const word of group) {
      let set = map.get(word);
      if (!set) {
        set = new Set();
        map.set(word, set);
      }
      set.add(groupIndex);
    }
  });
  return map;
})();

function makeError(message, statusCode, extra = {}) {
  const err = Error(message);
  err.statusCode = statusCode;
  Object.assign(err, extra);
  return err;
}

function cloneJson(value) {
  if (value === undefined || value === null || typeof value !== "object") {
    return value;
  }
  return structuredClone(value);
}

function tokenize(text) {
  if (typeof text !== "string" || !text.trim()) return [];
  const decamelized = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  return decamelized
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function expandTokens(tokens) {
  const exact = new Set();
  const groups = new Set();
  for (const token of tokens) {
    exact.add(token);
    const matchedGroups = WORD_TO_GROUPS.get(token);
    if (matchedGroups) {
      for (const idx of matchedGroups) groups.add(idx);
    }
  }
  return { exact, groups };
}

function scoreMatch(queryTokens, agent) {
  if (queryTokens.length === 0) return 0;
  const agentTokens = [
    ...tokenize(agent.role || ""),
    ...tokenize(agent.name || ""),
  ];
  if (Array.isArray(agent.capabilities)) {
    for (const cap of agent.capabilities) {
      if (typeof cap === "string") {
        agentTokens.push(...tokenize(cap));
      }
    }
  }
  if (agentTokens.length === 0) return 0;

  const agentExpanded = expandTokens(agentTokens);
  let score = 0;

  for (const token of queryTokens) {
    if (agentExpanded.exact.has(token)) {
      score++;
      continue;
    }
    const tokenGroups = WORD_TO_GROUPS.get(token);
    if (tokenGroups) {
      let matchedGroup = false;
      for (const g of tokenGroups) {
        if (agentExpanded.groups.has(g)) {
          matchedGroup = true;
          break;
        }
      }
      if (matchedGroup) {
        score++;
        continue;
      }
    }
    if (
      token.length >= 4 &&
      agentTokens.some(
        (at) =>
          at.length >= 4 && (at.startsWith(token) || token.startsWith(at)),
      )
    ) {
      score++;
    }
  }
  return score;
}

function splitGoalIntoClauses(goal) {
  const normalized = goal.trim();
  const lines = normalized.split(/\r?\n/);
  const stageOne = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    // Split inline numbered list items only when the line starts with "1." / "1)"
    if (/^1[.)]\s+/.test(trimmed)) {
      const inlineItems = trimmed.split(/\s+(?=\d+[.)]\s+)/);
      for (const item of inlineItems) {
        stageOne.push(item.replace(/^\s*\d+[.)]\s+/, "").trim());
      }
      continue;
    }
    stageOne.push(trimmed.replace(/^\s*(?:[-*•]+|\d+[.)])\s+/, "").trim());
  }

  const clauses = [];
  for (const chunk of stageOne) {
    if (!chunk) continue;
    const semiParts = chunk.split(/\s*;\s*/);
    for (const semiPart of semiParts) {
      if (!semiPart.trim()) continue;
      const thenParts = semiPart.split(/(?:,\s*|\s+)(?:and\s+)?then\s+/i);
      for (const part of thenParts) {
        const clean = part.trim().replace(/^[,;.\s]+|[,;\s]+$/g, "");
        if (clean) clauses.push(clean);
      }
    }
  }
  return clauses;
}

function copyTask(task) {
  return {
    taskId: task.taskId,
    id: task.id,
    goalId: task.goalId,
    title: task.title,
    role: task.role,
    assignee: task.assignee,
    dependsOn: [...task.dependsOn],
    payload: cloneJson(task.payload),
    status: task.status,
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    completedAt: task.completedAt,
    result: cloneJson(task.result),
    artifacts: cloneJson(task.artifacts),
    error: task.error,
  };
}

function copyMessage(msg) {
  return {
    seq: msg.seq,
    from: msg.from,
    to: msg.to,
    toName: msg.toName,
    channel: msg.channel,
    text: msg.text,
    data: cloneJson(msg.data),
    replyTo: msg.replyTo,
    at: msg.at,
  };
}

function copyStateEntry(entry) {
  return {
    key: entry.key,
    value: cloneJson(entry.value),
    updatedBy: entry.updatedBy,
    updatedAt: entry.updatedAt,
    version: entry.version,
  };
}

/**
 * Create a zero-dependency multi-agent swarm coordinator with a DAG task board,
 * message bus, optimistic-locking blackboard, and bounded event log.
 */
function createSwarm(options = {}) {
  const {
    agentHub,
    safetyGate,
    now = () => Date.now(),
    messageLimit = DEFAULT_MESSAGE_LIMIT,
    eventLimit = DEFAULT_EVENT_LIMIT,
  } = options;

  const resolvedMessageLimit =
    Number.isInteger(messageLimit) && messageLimit > 0
      ? messageLimit
      : DEFAULT_MESSAGE_LIMIT;
  const resolvedEventLimit =
    Number.isInteger(eventLimit) && eventLimit > 0
      ? eventLimit
      : DEFAULT_EVENT_LIMIT;

  const goals = new Map();
  const tasks = new Map();
  const messages = [];
  const events = [];
  const stateMap = new Map();
  const listeners = new Set();

  let goalSeq = 0;
  let messageSeq = 0;
  let eventSeq = 0;
  let halted = false;
  let haltReason = "";
  let haltSignal = null;
  let haltedWithGateBlocked = false;

  function emit(type, data = {}) {
    const event = {
      seq: ++eventSeq,
      type,
      at: now(),
      ...data,
    };
    events.push(event);
    if (events.length > resolvedEventLimit) {
      events.splice(0, events.length - resolvedEventLimit);
    }
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // Event listeners must not break swarm coordination.
      }
    }
    return event;
  }

  function listRegisteredAgents() {
    const list = agentHub?.list?.();
    return Array.isArray(list?.agents) ? list.agents : [];
  }

  function resolveAgent(ref) {
    if (typeof ref !== "string" || !ref.trim()) return null;
    const clean = ref.trim();
    const byId = agentHub?.get?.(clean);
    if (byId) return byId;
    const agents = listRegisteredAgents();
    for (const agent of agents) {
      if (agent.agentId === clean || agent.name === clean) {
        return agent;
      }
    }
    const lower = clean.toLowerCase();
    for (const agent of agents) {
      if (
        typeof agent.name === "string" &&
        agent.name.toLowerCase() === lower
      ) {
        return agent;
      }
    }
    return null;
  }

  function syncWithSafetyGate() {
    if (!safetyGate) return false;
    const blocked = Boolean(safetyGate.isBlocked?.());
    if (blocked) return true;
    if (halted) {
      const signalChanged =
        haltSignal != null &&
        safetyGate.signal != null &&
        safetyGate.signal !== haltSignal;
      if (haltedWithGateBlocked || signalChanged) {
        halted = false;
        haltReason = "";
        haltSignal = null;
        haltedWithGateBlocked = false;
      }
    }
    return false;
  }

  function assertNotHalted() {
    if (syncWithSafetyGate()) {
      const reason = safetyGate?.state?.()?.reason || haltReason || "Stopped";
      throw makeError(reason, 409);
    }
    if (halted) {
      throw makeError(haltReason || "Swarm is halted.", 409);
    }
  }

  function buildGoalSummary(goalRecord) {
    const counts = {
      pending: 0,
      ready: 0,
      in_progress: 0,
      done: 0,
      failed: 0,
      cancelled: 0,
    };
    for (const taskId of goalRecord.taskIds) {
      const task = tasks.get(taskId);
      if (task && counts[task.status] !== undefined) {
        counts[task.status]++;
      }
    }
    const total = goalRecord.taskIds.length;
    let status = "active";
    if (total > 0 && counts.done === total) {
      status = "done";
    } else if (counts.failed > 0) {
      status = "failed";
    } else if (counts.cancelled > 0) {
      status = "cancelled";
    }
    return {
      goalId: goalRecord.goalId,
      goal: goalRecord.goal,
      createdAt: goalRecord.createdAt,
      total,
      counts,
      status,
    };
  }

  function countActiveLoad(extraLoads) {
    const counts = new Map();
    for (const task of tasks.values()) {
      if (task.assignee && NON_TERMINAL_STATUSES.has(task.status)) {
        counts.set(task.assignee, (counts.get(task.assignee) ?? 0) + 1);
      }
    }
    if (extraLoads) {
      for (const [agentId, count] of extraLoads.entries()) {
        counts.set(agentId, (counts.get(agentId) ?? 0) + count);
      }
    }
    return counts;
  }

  function pickAutoAssignee(subtask, agents, extraLoads) {
    if (agents.length === 0) return null;

    let queryTokens;
    if (subtask.role) {
      queryTokens = tokenize(subtask.role);
    } else {
      queryTokens = tokenize(subtask.title).filter(
        (t) => t.length >= 2 && !STOP_WORDS.has(t),
      );
    }
    if (queryTokens.length === 0) return null;

    let bestScore = 0;
    let candidates = [];
    for (let i = 0; i < agents.length; i++) {
      const agent = agents[i];
      const score = scoreMatch(queryTokens, agent);
      if (score > 0) {
        if (subtask.role) {
          candidates.push({ agent, index: i, score });
        } else if (score > bestScore) {
          bestScore = score;
          candidates = [{ agent, index: i, score }];
        } else if (score === bestScore) {
          candidates.push({ agent, index: i, score });
        }
      }
    }
    if (candidates.length === 0) return null;

    const loadMap = countActiveLoad(extraLoads);
    candidates.sort((a, b) => {
      const loadA = loadMap.get(a.agent.agentId) ?? 0;
      const loadB = loadMap.get(b.agent.agentId) ?? 0;
      if (loadA !== loadB) return loadA - loadB;
      return a.index - b.index;
    });

    const chosen = candidates[0].agent.agentId;
    extraLoads.set(chosen, (extraLoads.get(chosen) ?? 0) + 1);
    return chosen;
  }

  function detectCycle(items) {
    const idSet = new Set(items.map((item) => item.taskId));
    const adj = new Map();
    for (const item of items) {
      adj.set(
        item.taskId,
        item.dependsOn.filter((dep) => idSet.has(dep)),
      );
    }
    const state = new Map(); // 0=unvisited, 1=visiting, 2=visited

    function visit(nodeId) {
      const s = state.get(nodeId) ?? 0;
      if (s === 1) return true;
      if (s === 2) return false;
      state.set(nodeId, 1);
      for (const dep of adj.get(nodeId) ?? []) {
        if (visit(dep)) return true;
      }
      state.set(nodeId, 2);
      return false;
    }

    for (const item of items) {
      if (visit(item.taskId)) return true;
    }
    return false;
  }

  function plan(input = {}) {
    assertNotHalted();
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw makeError("Expected a plan object.", 400);
    }

    const { goal, subtasks, autoAssign = true } = input;
    if (typeof goal !== "string" || !goal.trim()) {
      throw makeError("goal must be a non-empty string.", 400);
    }
    const cleanGoal = goal.trim();

    let rawSubtasks;
    if (subtasks === undefined || subtasks === null) {
      const clauses = splitGoalIntoClauses(cleanGoal);
      if (clauses.length >= 2) {
        rawSubtasks = clauses.map((clause, idx) => ({
          id: `step-${idx + 1}`,
          title: clause,
          dependsOn: idx > 0 ? [`step-${idx}`] : [],
        }));
      } else {
        rawSubtasks = [
          {
            id: "plan",
            title: `Plan and coordinate: ${cleanGoal}`,
            role: "planner",
            payload: { goal: cleanGoal },
          },
        ];
      }
    } else {
      if (!Array.isArray(subtasks) || subtasks.length === 0) {
        throw makeError("subtasks must be a non-empty array.", 400);
      }
      rawSubtasks = subtasks;
    }

    const nextGoalId = `goal-${++goalSeq}`;
    const usedCallerIds = new Set();
    let autoIdSeq = 0;

    // First pass: validate basic fields and allocate caller + internal taskIds.
    const normalized = rawSubtasks.map((sub) => {
      if (!sub || typeof sub !== "object" || Array.isArray(sub)) {
        throw makeError("Each subtask must be an object.", 400);
      }
      if (typeof sub.title !== "string" || !sub.title.trim()) {
        throw makeError("Each subtask requires a non-empty title.", 400);
      }
      let callerId;
      if (sub.id !== undefined && sub.id !== null) {
        if (typeof sub.id !== "string" || !sub.id.trim()) {
          throw makeError("Subtask id must be a non-empty string.", 400);
        }
        callerId = sub.id.trim();
      } else {
        do {
          callerId = `task-${++autoIdSeq}`;
        } while (usedCallerIds.has(callerId));
      }
      if (usedCallerIds.has(callerId)) {
        throw makeError(`Duplicate subtask id: ${callerId}`, 400);
      }
      usedCallerIds.add(callerId);

      if (sub.role != null && typeof sub.role !== "string") {
        throw makeError("Subtask role must be a string.", 400);
      }

      let explicitAssignee = null;
      if (
        sub.assignee !== undefined &&
        sub.assignee !== null &&
        sub.assignee !== ""
      ) {
        if (typeof sub.assignee !== "string") {
          throw makeError("Subtask assignee must be a string.", 400);
        }
        const resolved = resolveAgent(sub.assignee);
        if (!resolved) {
          throw makeError(`Unknown assignee: ${sub.assignee}`, 400);
        }
        explicitAssignee = resolved.agentId;
      }

      if (sub.dependsOn !== undefined && !Array.isArray(sub.dependsOn)) {
        throw makeError("dependsOn must be an array of task ids.", 400);
      }

      return {
        callerId,
        taskId: `${nextGoalId}-${callerId}`,
        title: sub.title.trim(),
        role: typeof sub.role === "string" ? sub.role.trim() : "",
        explicitAssignee,
        rawDependsOn: sub.dependsOn ?? [],
        payload: sub.payload !== undefined ? cloneJson(sub.payload) : null,
      };
    });

    const callerToInternal = new Map(
      normalized.map((item) => [item.callerId, item.taskId]),
    );

    // Second pass: resolve and validate dependencies.
    for (const item of normalized) {
      const seenDeps = new Set();
      const resolvedDeps = [];
      for (const rawDep of item.rawDependsOn) {
        if (typeof rawDep !== "string" || !rawDep.trim()) {
          throw makeError("Dependency id must be a non-empty string.", 400);
        }
        const depRef = rawDep.trim();
        if (depRef === item.callerId || depRef === item.taskId) {
          throw makeError(
            `Task "${item.callerId}" cannot depend on itself.`,
            400,
          );
        }
        let targetId = callerToInternal.get(depRef);
        if (!targetId && tasks.has(depRef)) {
          targetId = depRef;
        }
        if (!targetId) {
          throw makeError(`Unknown dependency: ${depRef}`, 400);
        }
        if (!seenDeps.has(targetId)) {
          seenDeps.add(targetId);
          resolvedDeps.push(targetId);
        }
      }
      item.dependsOn = resolvedDeps;
    }

    if (detectCycle(normalized)) {
      throw makeError("Subtasks contain a dependency cycle.", 400);
    }

    const agents = listRegisteredAgents();
    const extraLoads = new Map();
    const timestamp = now();
    const createdTasks = [];

    const goalRecord = {
      goalId: nextGoalId,
      goal: cleanGoal,
      createdAt: timestamp,
      taskIds: [],
    };
    goals.set(nextGoalId, goalRecord);

    for (const item of normalized) {
      let assignee = item.explicitAssignee;
      if (!assignee && autoAssign !== false) {
        assignee = pickAutoAssignee(item, agents, extraLoads);
      }

      const allDepsDone = item.dependsOn.every(
        (depId) => tasks.get(depId)?.status === "done",
      );
      const status =
        item.dependsOn.length === 0 || allDepsDone ? "ready" : "pending";

      const task = {
        taskId: item.taskId,
        id: item.callerId,
        goalId: nextGoalId,
        title: item.title,
        role: item.role,
        assignee: assignee ?? null,
        dependsOn: item.dependsOn,
        payload: item.payload,
        status,
        createdAt: timestamp,
        startedAt: null,
        completedAt: null,
        result: null,
        artifacts: null,
        error: null,
      };
      tasks.set(task.taskId, task);
      goalRecord.taskIds.push(task.taskId);
      createdTasks.push(task);
    }

    for (const task of createdTasks) {
      emit("task:created", { task: copyTask(task) });
      if (task.status === "ready") {
        emit("task:ready", { task: copyTask(task) });
      }
    }

    const summary = buildGoalSummary(goalRecord);
    return {
      ...summary,
      summary,
      tasks: createdTasks.map(copyTask),
    };
  }

  function listTasks(filters = {}) {
    const { goalId, assignee, role, status } = filters || {};

    let assigneeMatches = null;
    if (typeof assignee === "string" && assignee.trim()) {
      const clean = assignee.trim();
      const resolved = resolveAgent(clean);
      assigneeMatches = new Set([clean]);
      if (resolved) assigneeMatches.add(resolved.agentId);
    }

    const cleanRole =
      typeof role === "string" && role.trim()
        ? role.trim().toLowerCase()
        : null;
    const cleanStatus =
      typeof status === "string" && status.trim() ? status.trim() : null;
    const cleanGoalId =
      typeof goalId === "string" && goalId.trim() ? goalId.trim() : null;

    const matchedTasks = [];
    for (const task of tasks.values()) {
      if (cleanGoalId && task.goalId !== cleanGoalId) continue;
      if (
        assigneeMatches &&
        (!task.assignee || !assigneeMatches.has(task.assignee))
      ) {
        continue;
      }
      if (cleanRole && task.role.toLowerCase() !== cleanRole) continue;
      if (cleanStatus && task.status !== cleanStatus) continue;
      matchedTasks.push(copyTask(task));
    }

    const goalSummaries = [];
    for (const goalRecord of goals.values()) {
      if (cleanGoalId && goalRecord.goalId !== cleanGoalId) continue;
      goalSummaries.push(buildGoalSummary(goalRecord));
    }

    return {
      tasks: matchedTasks,
      goals: goalSummaries,
    };
  }

  function matchesAssignee(taskAssignee, agentRef) {
    if (!taskAssignee || !agentRef) return false;
    if (taskAssignee === agentRef) return true;
    const resolved = resolveAgent(agentRef);
    if (resolved && resolved.agentId === taskAssignee) return true;
    const assignedAgent = agentHub?.get?.(taskAssignee);
    if (assignedAgent && assignedAgent.name === agentRef) return true;
    return false;
  }

  function claim(taskId, input = {}) {
    assertNotHalted();
    const { agentId } = input || {};
    if (typeof agentId !== "string" || !agentId.trim()) {
      throw makeError("agentId is required.", 400);
    }
    const cleanAgentRef = agentId.trim();
    const task = tasks.get(taskId);
    if (!task) {
      throw makeError(`Unknown task: ${taskId}`, 404);
    }

    if (task.status === "in_progress") {
      if (matchesAssignee(task.assignee, cleanAgentRef)) {
        throw makeError(
          `Task "${task.taskId}" is already claimed by ${task.assignee}.`,
          409,
        );
      }
      throw makeError(
        `Task "${task.taskId}" is already claimed by another agent (${task.assignee}).`,
        409,
      );
    }
    if (task.status === "pending") {
      throw makeError(`Task "${task.taskId}" is blocked by dependencies.`, 409);
    }
    if (task.status !== "ready") {
      throw makeError(
        `Task "${task.taskId}" is not claimable (status: ${task.status}).`,
        409,
      );
    }
    if (
      task.assignee !== null &&
      !matchesAssignee(task.assignee, cleanAgentRef)
    ) {
      throw makeError(
        `Task "${task.taskId}" is assigned to another agent (${task.assignee}).`,
        409,
      );
    }

    const resolvedAgent = resolveAgent(cleanAgentRef);
    task.status = "in_progress";
    task.assignee = resolvedAgent ? resolvedAgent.agentId : cleanAgentRef;
    task.startedAt = now();

    const snapshot = copyTask(task);
    emit("task:claimed", { task: snapshot });
    return snapshot;
  }

  function validateNextMessage(nextMessage) {
    if (nextMessage === undefined || nextMessage === null) return null;
    if (typeof nextMessage === "string") {
      if (!nextMessage.trim()) {
        throw makeError("nextMessage text must be non-empty.", 400);
      }
      return { channel: "handoff", text: nextMessage };
    }
    if (typeof nextMessage === "object" && !Array.isArray(nextMessage)) {
      if (typeof nextMessage.text !== "string" || !nextMessage.text.trim()) {
        throw makeError("nextMessage.text must be a non-empty string.", 400);
      }
      return {
        to: nextMessage.to,
        channel: nextMessage.channel ?? "handoff",
        text: nextMessage.text,
        data: nextMessage.data,
        replyTo: nextMessage.replyTo,
      };
    }
    throw makeError("nextMessage must be a string or object.", 400);
  }

  function complete(taskId, input = {}) {
    assertNotHalted();
    const { agentId, result, artifacts, nextMessage } = input || {};
    if (typeof agentId !== "string" || !agentId.trim()) {
      throw makeError("agentId is required.", 400);
    }
    const cleanAgentRef = agentId.trim();
    const task = tasks.get(taskId);
    if (!task) {
      throw makeError(`Unknown task: ${taskId}`, 404);
    }
    if (task.status !== "in_progress") {
      throw makeError(
        `Task "${task.taskId}" is not in progress (status: ${task.status}).`,
        409,
      );
    }
    if (!matchesAssignee(task.assignee, cleanAgentRef)) {
      throw makeError(
        `Task "${task.taskId}" is assigned to another agent (${task.assignee}).`,
        409,
      );
    }

    const validatedHandoff = validateNextMessage(nextMessage);

    task.status = "done";
    task.completedAt = now();
    task.result = result !== undefined ? cloneJson(result) : null;
    task.artifacts = artifacts !== undefined ? cloneJson(artifacts) : null;

    const completedSnapshot = copyTask(task);
    emit("task:completed", { task: completedSnapshot });

    const unlocked = [];
    for (const candidate of tasks.values()) {
      if (candidate.status !== "pending") continue;
      if (!candidate.dependsOn.includes(task.taskId)) continue;
      const allDone = candidate.dependsOn.every(
        (depId) => tasks.get(depId)?.status === "done",
      );
      if (allDone) {
        candidate.status = "ready";
        const unlockedSnapshot = copyTask(candidate);
        unlocked.push(unlockedSnapshot);
        emit("task:ready", { task: unlockedSnapshot });
      }
    }

    if (validatedHandoff) {
      postMessage({
        ...validatedHandoff,
        from: task.assignee,
      });
    }

    const goalRecord = goals.get(task.goalId);
    if (goalRecord) {
      const summary = buildGoalSummary(goalRecord);
      if (summary.status === "done") {
        emit("goal:completed", {
          goalId: goalRecord.goalId,
          goal: goalRecord.goal,
          summary,
        });
      }
    }

    return {
      task: completedSnapshot,
      unlocked,
    };
  }

  function fail(taskId, input = {}) {
    assertNotHalted();
    const { agentId, error } = input || {};
    if (typeof agentId !== "string" || !agentId.trim()) {
      throw makeError("agentId is required.", 400);
    }
    const cleanAgentRef = agentId.trim();
    const task = tasks.get(taskId);
    if (!task) {
      throw makeError(`Unknown task: ${taskId}`, 404);
    }
    if (task.status !== "in_progress") {
      throw makeError(
        `Task "${task.taskId}" is not in progress (status: ${task.status}).`,
        409,
      );
    }
    if (!matchesAssignee(task.assignee, cleanAgentRef)) {
      throw makeError(
        `Task "${task.taskId}" is assigned to another agent (${task.assignee}).`,
        409,
      );
    }

    const errorText =
      typeof error === "string" && error.trim()
        ? error.trim()
        : error != null
          ? String(error)
          : "Task failed";

    task.status = "failed";
    task.completedAt = now();
    task.error = errorText;

    const failedSnapshot = copyTask(task);
    postMessage({
      from: task.assignee,
      to: null,
      channel: "alerts",
      text: `Task "${task.title}" failed: ${errorText}`,
      data: {
        taskId: task.taskId,
        goalId: task.goalId,
        error: errorText,
      },
    });
    emit("task:failed", { task: failedSnapshot });
    return failedSnapshot;
  }

  function halt(reason = "Stopped") {
    const resolvedReason =
      typeof reason === "string" && reason.trim() ? reason.trim() : "Stopped";

    // Idempotent per halt cycle (while allowing a fresh halt after safetyGate.beginRun()).
    const signalChanged =
      safetyGate &&
      haltSignal != null &&
      safetyGate.signal != null &&
      safetyGate.signal !== haltSignal;
    if (halted && !signalChanged) {
      return {
        halted: true,
        alreadyHalted: true,
        reason: haltReason,
        cancelledTaskIds: [],
      };
    }

    halted = true;
    haltReason = resolvedReason;
    haltSignal = safetyGate?.signal ?? null;
    haltedWithGateBlocked = Boolean(safetyGate?.isBlocked?.());

    const timestamp = now();
    const cancelledTaskIds = [];
    for (const task of tasks.values()) {
      if (NON_TERMINAL_STATUSES.has(task.status)) {
        task.status = "cancelled";
        task.completedAt = timestamp;
        task.error = resolvedReason;
        cancelledTaskIds.push(task.taskId);
      }
    }

    postMessage({
      from: "system",
      to: null,
      channel: "alerts",
      text: resolvedReason,
      data: { reason: resolvedReason, cancelledTaskIds },
    });
    emit("swarm:halted", {
      reason: resolvedReason,
      cancelledCount: cancelledTaskIds.length,
      cancelledTaskIds,
    });

    return {
      halted: true,
      alreadyHalted: false,
      reason: resolvedReason,
      cancelledTaskIds,
    };
  }

  function postMessage(input = {}, context = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw makeError("Expected a message object.", 400);
    }
    const { from, to, channel, text, data, replyTo } = input;
    if (typeof text !== "string" || !text.trim()) {
      throw makeError("text must be a non-empty string.", 400);
    }

    const resolvedFrom =
      typeof from === "string" && from.trim()
        ? from.trim()
        : typeof context?.headerAgent === "string" && context.headerAgent.trim()
          ? context.headerAgent.trim()
          : "bridge";

    let resolvedTo = null;
    let toName = null;
    if (to !== undefined && to !== null) {
      if (typeof to !== "string") {
        throw makeError("to must be a string.", 400);
      }
      const cleanTo = to.trim();
      if (cleanTo && cleanTo !== "*") {
        const agent = resolveAgent(cleanTo);
        if (agent) {
          resolvedTo = agent.agentId;
          toName = agent.name;
        } else {
          resolvedTo = cleanTo;
        }
      }
    }

    const resolvedChannel =
      typeof channel === "string" && channel.trim()
        ? channel.trim()
        : "general";

    const msg = {
      seq: ++messageSeq,
      from: resolvedFrom,
      to: resolvedTo,
      toName,
      channel: resolvedChannel,
      text,
      data: data !== undefined ? cloneJson(data) : null,
      replyTo: replyTo ?? null,
      at: now(),
    };

    messages.push(msg);
    if (messages.length > resolvedMessageLimit) {
      messages.splice(0, messages.length - resolvedMessageLimit);
    }

    const snapshot = copyMessage(msg);
    emit("message", { message: snapshot });
    return snapshot;
  }

  /**
   * Read messages from the ring buffer.
   * When `for` is provided, returns broadcasts (`to === null`, including broadcasts
   * sent by that agent itself) and direct messages addressed to that agent's id or name.
   */
  function readMessages(filters = {}) {
    const { for: forAgent, since, channel, limit } = filters || {};

    let sinceSeq = 0;
    if (since !== undefined && since !== null && since !== "") {
      const parsed = Number(since);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw makeError("since must be a non-negative number.", 400);
      }
      sinceSeq = parsed;
    }

    let resolvedLimit = DEFAULT_READ_LIMIT;
    if (limit !== undefined && limit !== null && limit !== "") {
      const parsed = Number(limit);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw makeError("limit must be a positive number.", 400);
      }
      resolvedLimit = Math.min(MAX_READ_LIMIT, Math.floor(parsed));
    }

    const cleanChannel =
      typeof channel === "string" && channel.trim() ? channel.trim() : null;

    let recipientMatchers = null;
    if (typeof forAgent === "string" && forAgent.trim()) {
      const cleanFor = forAgent.trim();
      const resolved = resolveAgent(cleanFor);
      recipientMatchers = new Set([cleanFor]);
      if (resolved) {
        recipientMatchers.add(resolved.agentId);
        if (resolved.name) recipientMatchers.add(resolved.name);
      }
    }

    const matched = [];
    for (const msg of messages) {
      if (msg.seq <= sinceSeq) continue;
      if (cleanChannel && msg.channel !== cleanChannel) continue;
      if (recipientMatchers && msg.to !== null) {
        const directMatch =
          recipientMatchers.has(msg.to) ||
          (msg.toName && recipientMatchers.has(msg.toName));
        if (!directMatch) continue;
      }
      matched.push(copyMessage(msg));
      if (matched.length >= resolvedLimit) break;
    }

    const lastSeq =
      matched.length > 0 ? matched[matched.length - 1].seq : messageSeq;

    return {
      messages: matched,
      lastSeq,
    };
  }

  function getState(key) {
    if (key !== undefined && key !== null && key !== "") {
      if (typeof key !== "string") {
        throw makeError("key must be a string.", 400);
      }
      const entry = stateMap.get(key);
      if (!entry) {
        throw makeError(`State key not found: ${key}`, 404);
      }
      return copyStateEntry(entry);
    }

    const state = {};
    for (const [k, entry] of stateMap.entries()) {
      state[k] = copyStateEntry(entry);
    }
    return { state };
  }

  function setState(key, input = {}) {
    if (typeof key !== "string" || !key.trim()) {
      throw makeError("key must be a non-empty string.", 400);
    }
    const cleanKey = key.trim();
    if (!SAFE_KEY_RE.test(cleanKey)) {
      throw makeError(
        "key must contain only alphanumeric characters or . _ : / -",
        400,
      );
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw makeError("Expected a state update object.", 400);
    }

    const { value, expectedVersion, updatedBy } = input;
    if (value === undefined) {
      throw makeError("value is required.", 400);
    }

    const existing = stateMap.get(cleanKey);
    const currentVersion = existing ? existing.version : 0;

    if (expectedVersion !== undefined && expectedVersion !== null) {
      if (
        typeof expectedVersion !== "number" ||
        !Number.isInteger(expectedVersion) ||
        expectedVersion < 0
      ) {
        throw makeError("expectedVersion must be a non-negative integer.", 400);
      }
      if (expectedVersion !== currentVersion) {
        throw makeError(
          `Version conflict for "${cleanKey}": expected ${expectedVersion}, current ${currentVersion}.`,
          409,
          { currentVersion },
        );
      }
    }

    const nextVersion = currentVersion + 1;
    const entry = {
      key: cleanKey,
      value: cloneJson(value),
      updatedBy:
        typeof updatedBy === "string" && updatedBy.trim()
          ? updatedBy.trim()
          : "bridge",
      updatedAt: now(),
      version: nextVersion,
    };
    stateMap.set(cleanKey, entry);

    const snapshot = copyStateEntry(entry);
    emit("state:updated", {
      key: snapshot.key,
      value: cloneJson(snapshot.value),
      version: snapshot.version,
      updatedBy: snapshot.updatedBy,
      updatedAt: snapshot.updatedAt,
      entry: snapshot,
    });
    return snapshot;
  }

  function getEvents({ since = 0 } = {}) {
    const parsedSince = Number.isFinite(Number(since)) ? Number(since) : 0;
    return events.filter((ev) => ev.seq > parsedSince);
  }

  function recordLeaseChanged(event = {}) {
    emit("lease:changed", {
      activeLease: event.activeLease ? cloneJson(event.activeLease) : null,
      queueDepth: event.queueDepth ?? 0,
      reason: event.reason ?? "",
    });
  }

  function subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function destroy() {
    listeners.clear();
  }

  return {
    plan,
    listTasks,
    claim,
    complete,
    fail,
    halt,
    postMessage,
    readMessages,
    getState,
    setState,
    getEvents,
    recordLeaseChanged,
    subscribe,
    destroy,
  };
}

module.exports = {
  createSwarm,
  DEFAULT_MESSAGE_LIMIT,
  DEFAULT_EVENT_LIMIT,
  VALID_TASK_STATUSES,
};
