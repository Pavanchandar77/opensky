const { spoken, withoutCommandPrefix } = require("./languages");
const { windowsApps } = require("./windows-apps");
const { appName, folders, programs } = require("./commands");

const TURBO_SHORTCUTS = Object.freeze({
  copy: { action: "press", text: "primary+c" },
  paste: { action: "press", text: "primary+v" },
  undo: { action: "press", text: "primary+z" },
  redo: {
    darwin: { action: "press", text: "primary+shift+z" },
    default: { action: "press", text: "primary+y" },
  },
  "new tab": { action: "press", text: "primary+t" },
  "close tab": { action: "press", text: "primary+w" },
  refresh: { action: "press", text: "primary+r" },
  reload: { action: "press", text: "primary+r" },
  save: { action: "press", text: "primary+s" },
  find: { action: "press", text: "primary+f" },
  minimize: {
    darwin: { action: "press", text: "primary+m" },
    default: { action: "press", text: "meta+down" },
  },
  maximize: {
    darwin: { action: "press", text: "ctrl+primary+f" },
    default: { action: "press", text: "meta+up" },
  },
  back: {
    darwin: { action: "press", text: "primary+[" },
    default: { action: "press", text: "alt+left" },
  },
  forward: {
    darwin: { action: "press", text: "primary+]" },
    default: { action: "press", text: "alt+right" },
  },
  "scroll up fast": { action: "scroll", dy: -600 },
  "scroll down fast": { action: "scroll", dy: 600 },
  "page up": { action: "press", text: "pageup" },
  "page down": { action: "press", text: "pagedown" },
  top: {
    darwin: { action: "press", text: "primary+up" },
    default: { action: "press", text: "ctrl+home" },
  },
  bottom: {
    darwin: { action: "press", text: "primary+down" },
    default: { action: "press", text: "ctrl+end" },
  },
});

function normalizeLabel(value) {
  return String(value).trim().replace(/\s+/g, " ").toLowerCase();
}

function controlPoint(control) {
  if (!control || typeof control !== "object") return null;
  const rawLabel = control.name ?? control.label;
  if (typeof rawLabel !== "string" || !rawLabel.trim()) return null;
  const x = Number.isFinite(control.x)
    ? control.x
    : Number.isFinite(control.left) && Number.isFinite(control.w)
      ? Math.round(control.left + control.w / 2)
      : NaN;
  const y = Number.isFinite(control.y)
    ? control.y
    : Number.isFinite(control.top) && Number.isFinite(control.h)
      ? Math.round(control.top + control.h / 2)
      : NaN;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 ||
    x > 1000 ||
    y < 0 ||
    y > 1000
  ) {
    return null;
  }
  return { control, norm: normalizeLabel(rawLabel), x, y };
}

/**
 * Match a control label against a cached controls list.
 * Checks case-insensitive exact match first, then unique prefix, then unique substring.
 */
function matchNamedControl(label, controls) {
  if (
    typeof label !== "string" ||
    !label.trim() ||
    !Array.isArray(controls) ||
    !controls.length
  ) {
    return null;
  }
  const needle = normalizeLabel(label);
  const candidates = controls.map(controlPoint).filter(Boolean);
  if (!candidates.length) return null;

  const exact = candidates.filter((c) => c.norm === needle);
  if (exact.length === 1) return exact[0].control;
  if (exact.length > 1) return null;

  const prefix = candidates.filter((c) => c.norm.startsWith(needle));
  if (prefix.length === 1) return prefix[0].control;
  if (prefix.length > 1) return null;

  const substr = candidates.filter((c) => c.norm.includes(needle));
  if (substr.length === 1) return substr[0].control;
  return null;
}

function resolveOpenTarget(rawName, kind, platform) {
  const name =
    kind === "folder" && rawName === "download"
      ? "downloads"
      : appName(rawName);
  const isFolder = kind !== "app" && folders.includes(name);
  const isApp =
    kind !== "folder" &&
    (Object.hasOwn(programs, name) ||
      (platform === "win32" && windowsApps.includes(name)));
  return isFolder || isApp ? { action: "open", text: name } : null;
}

function resolveShortcut(entry, platform) {
  if (!entry) return null;
  if (Object.hasOwn(entry, "action")) return { ...entry };
  const chosen = platform === "darwin" ? entry.darwin : entry.default;
  return chosen ? { ...chosen } : null;
}

/**
 * Route high-frequency desktop intents locally without hitting an LLM.
 * Returns an executable desktop step or null to fall back to the model.
 */
function routeFastPath(input, options = {}) {
  if (typeof input !== "string" || !input.trim()) return null;
  const platform = options.platform ?? process.platform;
  const trimmed = input.trim();

  if (/^(?:type|label|annotate|highlight|press)\b/i.test(trimmed)) return null;

  const stripped = withoutCommandPrefix(trimmed);
  const clickMatch =
    /^(?:please,?\s+)?click\s+(?:"([^"]+)"|'([^']+)')(?:\s*,?\s*please)?[.!?。！]*$/i.exec(
      stripped,
    );
  if (clickMatch) {
    const label = (clickMatch[1] ?? clickMatch[2] ?? "").trim();
    const matched = matchNamedControl(label, options.controls);
    const point = controlPoint(matched);
    if (!point) return null;
    return {
      action: "click",
      x: point.x,
      y: point.y,
      matchedControl: matched,
    };
  }

  const text = spoken(trimmed);
  if (!text) return null;

  if (Object.hasOwn(TURBO_SHORTCUTS, text)) {
    return resolveShortcut(TURBO_SHORTCUTS[text], platform);
  }

  const openMatch =
    /^(?:open(?:\s+up)?|switch\s+to|focus(?:\s+on)?)\s+(?:(?:my|the)\s+)?([a-z0-9 ._-]+?)(?:\s+(app|folder))?$/.exec(
      text,
    );
  if (openMatch) {
    return resolveOpenTarget(openMatch[1], openMatch[2], platform);
  }

  return null;
}

module.exports = {
  routeFastPath,
  matchNamedControl,
  TURBO_SHORTCUTS,
};
