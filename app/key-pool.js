const KNOWN_KEY_PREFIXES = /(?:AIza|AQ\.|gsk_)/;
const CONCATENATED_KEY_SPLIT = /(?<=.)(?=(?:AIza|AQ\.|gsk_))/;

/**
 * Parse a single key, a separated string, or nested arrays of keys into a
 * deduplicated list of trimmed non-empty keys. Splits tokens that contain a
 * later occurrence of a known key prefix (recovering keys concatenated when an
 * input strips newlines on paste).
 */
function parseKeyList(raw) {
  const seen = new Set();
  const result = [];
  const visit = (item) => {
    if (Array.isArray(item)) {
      for (const entry of item) visit(entry);
      return;
    }
    if (typeof item !== "string") return;
    for (const token of item.split(/[\s,;]+/)) {
      const trimmed = token.trim();
      if (!trimmed) continue;
      const parts = KNOWN_KEY_PREFIXES.test(trimmed.slice(1))
        ? trimmed.split(CONCATENATED_KEY_SPLIT)
        : [trimmed];
      for (const part of parts) {
        const key = part.trim();
        if (key && !seen.has(key)) {
          seen.add(key);
          result.push(key);
        }
      }
    }
  };
  visit(raw);
  return result;
}

/**
 * Parse an HTTP Retry-After header value (seconds or HTTP-date) into ms.
 */
function parseRetryAfter(value, now = Date.now) {
  if (value == null) return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    return Number.isFinite(seconds) && seconds >= 0
      ? Math.round(seconds * 1000)
      : undefined;
  }
  const timestamp = Date.parse(text);
  if (Number.isNaN(timestamp)) return undefined;
  const currentNow = typeof now === "function" ? now() : now;
  return Math.max(0, timestamp - currentNow);
}

/**
 * Return true if an HTTP response indicates a rate limit (429 or an error
 * response mentioning RESOURCE_EXHAUSTED) without consuming the original body.
 */
async function isRateLimitResponse(response) {
  if (!response) return false;
  if (response.status === 429) return true;
  if (response.ok || (response.status >= 200 && response.status < 300)) {
    return false;
  }
  if (typeof response.clone === "function") {
    try {
      const text = await response.clone().text();
      return /RESOURCE_EXHAUSTED/i.test(text);
    } catch {
      return false;
    }
  }
  if (typeof response.body === "string") {
    return /RESOURCE_EXHAUSTED/i.test(response.body);
  }
  return false;
}

/**
 * Redact any raw keys from error/diagnostic text.
 */
function redactKeys(text, keys) {
  if (typeof text !== "string" || !text) return text;
  const list = parseKeyList(keys).sort((a, b) => b.length - a.length);
  let output = text;
  for (const key of list) {
    output = output.split(key).join("[redacted]");
  }
  return output;
}

/**
 * Create a rotating key pool with per-key cooldown tracking.
 */
function createKeyPool(keys, { cooldownMs = 60_000, now = Date.now } = {}) {
  const list = parseKeyList(keys);
  const cooldowns = new Map();
  let cursor = 0;

  const prune = (t) => {
    for (const [key, expiresAt] of cooldowns) {
      if (t >= expiresAt) cooldowns.delete(key);
    }
  };

  const firstAvailableIndex = (t, start = cursor) => {
    if (!list.length) return -1;
    for (let offset = 0; offset < list.length; offset++) {
      const index = (start + offset) % list.length;
      const expiresAt = cooldowns.get(list[index]);
      if (expiresAt === undefined || t >= expiresAt) return index;
    }
    return -1;
  };

  const current = () => {
    if (!list.length) return null;
    const t = now();
    prune(t);
    const index = firstAvailableIndex(t, cursor);
    if (index !== -1) {
      cursor = index;
      return list[index];
    }
    let soonestKey = list[0];
    let soonestExpiry = cooldowns.get(soonestKey) ?? t;
    for (let i = 1; i < list.length; i++) {
      const key = list[i];
      const expiresAt = cooldowns.get(key) ?? t;
      if (expiresAt < soonestExpiry) {
        soonestExpiry = expiresAt;
        soonestKey = key;
      }
    }
    return {
      key: soonestKey,
      allCoolingDown: true,
      retryAfterMs: Math.max(0, soonestExpiry - t),
    };
  };

  const markRateLimited = (key, retryAfterMs) => {
    const idx = list.indexOf(key);
    if (idx === -1) return;
    const t = now();
    prune(t);
    const duration =
      typeof retryAfterMs === "number" &&
      Number.isFinite(retryAfterMs) &&
      retryAfterMs > 0
        ? retryAfterMs
        : cooldownMs;
    cooldowns.set(key, t + duration);
    if (idx === cursor || cooldowns.has(list[cursor])) {
      const nextIndex = firstAvailableIndex(t, (idx + 1) % list.length);
      cursor = nextIndex !== -1 ? nextIndex : (idx + 1) % list.length;
    }
  };

  const rotateOnRateLimit = (failedKey, retryAfterMs) => {
    markRateLimited(failedKey, retryAfterMs);
    const next = current();
    return typeof next === "string" ? next : null;
  };

  const status = () => {
    const t = now();
    prune(t);
    const coolingDown = cooldowns.size;
    const available = Math.max(0, list.length - coolingDown);
    const activeIndex = available > 0 ? firstAvailableIndex(t, cursor) : -1;
    return {
      total: list.length,
      available,
      coolingDown,
      activeIndex,
    };
  };

  return {
    get size() {
      return list.length;
    },
    current,
    markRateLimited,
    rotateOnRateLimit,
    status,
  };
}

const pools = new Map();

function sameKeyList(a, b) {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/**
 * Get or replace a provider-scoped key pool so cooldowns survive across
 * requests in the same process when the key list is unchanged.
 */
function getPool(name, keys, options) {
  const normalized = parseKeyList(keys);
  const existing = pools.get(name);
  if (existing && sameKeyList(existing.keys, normalized)) {
    return existing.pool;
  }
  const pool = createKeyPool(normalized, options);
  pools.set(name, { keys: normalized, pool });
  return pool;
}

function clearPools() {
  pools.clear();
}

function withKeyHeader(headers, headerName, headerPrefix, key) {
  const next = {};
  const target = headerName.toLowerCase();
  if (headers instanceof Headers) {
    for (const [k, v] of headers.entries()) {
      if (k.toLowerCase() !== target) next[k] = v;
    }
  } else if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      if (String(k).toLowerCase() !== target) next[k] = v;
    }
  } else if (headers && typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() !== target) next[k] = v;
    }
  }
  next[headerName] = headerPrefix + key;
  return next;
}

/**
 * Send a request using a key pool, rotating on 429 / RESOURCE_EXHAUSTED up to
 * pool.size - 1 rotations. Never sends with an already-cooling key.
 */
async function fetchWithKeyPool(
  request,
  url,
  init = {},
  pool,
  { headerName = "Authorization", headerPrefix } = {},
) {
  if (init?.signal?.aborted) {
    init.signal.throwIfAborted();
  }
  const prefix =
    headerPrefix !== undefined
      ? headerPrefix
      : headerName.toLowerCase() === "authorization"
        ? "Bearer "
        : "";
  const first = pool?.current?.();
  if (!first || (typeof first === "object" && first.allCoolingDown)) {
    throw Object.assign(
      Error("All API keys are cooling down due to rate limits."),
      {
        exhausted: true,
        retryAfterMs: first?.retryAfterMs,
      },
    );
  }

  const maxAttempts = Math.max(1, pool.size);
  let activeKey = first;
  let lastResponse = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const headers = withKeyHeader(init.headers, headerName, prefix, activeKey);
    let response;
    try {
      response = await request(url, { ...init, headers });
    } catch (error) {
      if (error && typeof error.message === "string") {
        error.message = redactKeys(error.message, [activeKey]);
      }
      throw error;
    }

    if (!(await isRateLimitResponse(response))) {
      return { response, exhausted: false };
    }

    lastResponse = response;
    const retryAfterMs = parseRetryAfter(
      response.headers?.get?.("retry-after"),
    );
    const nextKey = pool.rotateOnRateLimit(activeKey, retryAfterMs);
    if (!nextKey || attempt + 1 >= maxAttempts) {
      return { response: lastResponse, exhausted: true };
    }
    response.body?.cancel?.().catch(() => {});
    activeKey = nextKey;
  }

  return { response: lastResponse, exhausted: true };
}

function groqFallbackAvailable({ groqFallback, groqKey } = {}) {
  return groqFallback !== false && parseKeyList(groqKey).length > 0;
}

module.exports = {
  parseKeyList,
  parseRetryAfter,
  isRateLimitResponse,
  redactKeys,
  createKeyPool,
  pools,
  getPool,
  clearPools,
  fetchWithKeyPool,
  groqFallbackAvailable,
};
