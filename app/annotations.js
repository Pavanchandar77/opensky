const ANNOTATION_KINDS = ["box", "arrow", "ring", "callout", "clear"];
const DEFAULT_DURATION_MS = 3000;
const MIN_DURATION_MS = 500;
const MAX_DURATION_MS = 15000;

const TOKEN_COLORS = new Set([
  "accent",
  "sky",
  "ice",
  "ok",
  "warn",
  "stop",
  "primary",
]);
const HEX_COLOR = /^#(?:[\da-f]{3}|[\da-f]{6})$/i;

function isGridNumber(value) {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1000
  );
}

function normalizeDuration(durationMs) {
  if (durationMs == null) return DEFAULT_DURATION_MS;
  if (
    typeof durationMs !== "number" ||
    !Number.isFinite(durationMs) ||
    durationMs < 0
  )
    throw Error("Invalid region");
  if (durationMs === 0) return 0;
  return Math.min(
    MAX_DURATION_MS,
    Math.max(MIN_DURATION_MS, Math.round(durationMs)),
  );
}

function normalizeColor(color) {
  if (color == null || color === "") return undefined;
  if (typeof color !== "string") throw Error("Invalid text");
  const trimmed = color.trim();
  const lower = trimmed.toLowerCase();
  if (TOKEN_COLORS.has(lower)) return lower;
  if (HEX_COLOR.test(trimmed)) return trimmed;
  throw Error("Invalid text");
}

function normalizeText(text, required = false) {
  if (text == null) {
    if (required) throw Error("Invalid text");
    return undefined;
  }
  if (typeof text !== "string") throw Error("Invalid text");
  const trimmed = text.trim();
  if (required && !trimmed) throw Error("Invalid text");
  if (trimmed.length > 5000) throw Error("Invalid text");
  return trimmed || undefined;
}

/**
 * Validate and normalize an on-screen annotation payload on the 0..1000 grid.
 */
function normalizeAnnotation(input) {
  if (!input || typeof input !== "object") throw Error("Unsupported action");
  const kind =
    typeof input.kind === "string" ? input.kind.trim().toLowerCase() : "";
  if (!ANNOTATION_KINDS.includes(kind)) throw Error("Unsupported action");

  if (kind === "clear") {
    return { kind: "clear", durationMs: 0 };
  }

  const { x, y, w, h, fromX, fromY, radius } = input;
  if (!isGridNumber(x) || !isGridNumber(y)) throw Error("Invalid position");

  const durationMs = normalizeDuration(input.durationMs);
  const color = normalizeColor(input.color);
  const text = normalizeText(input.text, kind === "callout");

  const result = { kind, x, y, durationMs };

  if (kind === "box") {
    if (
      typeof w !== "number" ||
      typeof h !== "number" ||
      !Number.isFinite(w) ||
      !Number.isFinite(h) ||
      w <= 0 ||
      h <= 0 ||
      x + w > 1000 ||
      y + h > 1000
    )
      throw Error("Invalid region");
    result.w = w;
    result.h = h;
  } else if (w != null || h != null) {
    if (
      typeof w !== "number" ||
      typeof h !== "number" ||
      !Number.isFinite(w) ||
      !Number.isFinite(h) ||
      w <= 0 ||
      h <= 0 ||
      x + w > 1000 ||
      y + h > 1000
    )
      throw Error("Invalid region");
    result.w = w;
    result.h = h;
  }

  if (fromX != null || fromY != null) {
    if (!isGridNumber(fromX) || !isGridNumber(fromY))
      throw Error("Invalid position");
    result.fromX = fromX;
    result.fromY = fromY;
  }

  if (radius != null) {
    if (
      typeof radius !== "number" ||
      !Number.isFinite(radius) ||
      radius <= 0 ||
      radius > 500
    )
      throw Error("Invalid region");
    result.radius = radius;
  }

  if (text !== undefined) result.text = text;
  if (color !== undefined) result.color = color;

  return result;
}

module.exports = {
  normalizeAnnotation,
  ANNOTATION_KINDS,
  DEFAULT_DURATION_MS,
  MIN_DURATION_MS,
  MAX_DURATION_MS,
  TOKEN_COLORS,
};
