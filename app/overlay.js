// Corner shapes follow the system, as in Opensky's other windows.
if (!/Mac/.test(navigator.platform))
  document.documentElement.classList.add("win");
if (navigator.platform.startsWith("Win"))
  document.documentElement.classList.add("windows");
// The full-screen window can be a fraction of a DIP wider than the monitor.
// Position its marks from the native pixel offset when supplied.
function overlayPoint({ x, y }, pixel) {
  if (pixel)
    return { x: pixel.x / devicePixelRatio, y: pixel.y / devicePixelRatio };
  return { x: (x * innerWidth) / 1000, y: (y * innerHeight) / 1000 };
}
const place = (el, left, top, width, height) =>
  Object.assign(el.style, {
    left: left + "px",
    top: top + "px",
    width: width + "px",
    height: height + "px",
  });
const markTimers = new Set();
function clearAll() {
  for (const timer of markTimers) clearTimeout(timer);
  markTimers.clear();
  document.body.replaceChildren();
}
function add(action, className = action) {
  const el = document.createElement("div");
  el.className = "mark " + className;
  document.body.append(el);
  return el;
}
function applyColor(el, color) {
  if (!color) return;
  const value = color.startsWith("#") ? color : `var(--color-${color})`;
  el.style?.setProperty?.("--mark-color", value);
}
function scheduleRemoval(el, durationMs) {
  if (!(durationMs > 0)) return;
  const fadeMs = 200;
  const fadeAt = Math.max(0, durationMs - fadeMs);
  const fadeTimer = setTimeout(() => {
    markTimers.delete(fadeTimer);
    el.classList?.add("leaving");
    const removeTimer = setTimeout(() => {
      markTimers.delete(removeTimer);
      el.remove?.();
    }, fadeMs);
    markTimers.add(removeTimer);
  }, fadeAt);
  markTimers.add(fadeTimer);
}
// A box stands a little outside its target, but never off the screen.
function drawBox(el, x, y, w, h) {
  const edge = 4;
  const left = Math.max(edge, x - 10);
  const top = Math.max(edge, y - 10);
  const right = Math.min(innerWidth - edge, x + w + 10);
  const bottom = Math.min(innerHeight - edge, y + h + 10);
  place(el, left, top, Math.max(0, right - left), Math.max(0, bottom - top));
}
function drawLine(el, x, y, w, h) {
  place(el, x, y, w, h);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", "100%");
  svg.innerHTML = '<line x2="100%" y2="100%"/>';
  el.append(svg);
}
function drawRing(s, x, y) {
  const el = add("ring", "annotation-ring");
  applyColor(el, s.color);
  const radius = Math.max(12, Math.min(160, s.radius ?? 24));
  place(el, x - radius, y - radius, radius * 2, radius * 2);
  const pulse = document.createElement("i");
  pulse.className = "ring-pulse";
  const core = document.createElement("i");
  core.className = "ring-core";
  el.append(pulse, core);
  if (s.text) placeCaption(el, s.text);
  scheduleRemoval(el, s.durationMs ?? 3000);
}
function drawCallout(s, x, y) {
  const el = add("callout", "annotation-callout");
  applyColor(el, s.color);
  place(el, x, y, 0, 0);
  const pill = bubble(s.text || "");
  el.append(pill);
  const w = pill.offsetWidth || 80;
  const h = pill.offsetHeight || 28;
  const gap = 14;
  const above = y - gap - h >= 8;
  pill.style.left = inside(x - w / 2, innerWidth - w) - x + "px";
  pill.style.top =
    inside(above ? y - gap - h : y + gap, innerHeight - h) - y + "px";
  scheduleRemoval(el, s.durationMs ?? 3000);
}
function drawArrow(s, x, y) {
  const el = add("arrow", "annotation-arrow");
  applyColor(el, s.color);
  place(el, 0, 0, innerWidth, innerHeight);
  const tx =
    s.fromX != null
      ? (s.fromX * innerWidth) / 1000
      : Math.max(
          16,
          Math.min(innerWidth - 16, x + (x > innerWidth / 2 ? -76 : 76)),
        );
  const ty =
    s.fromY != null
      ? (s.fromY * innerHeight) / 1000
      : Math.max(
          16,
          Math.min(innerHeight - 16, y + (y > innerHeight / 2 ? -58 : 58)),
        );
  const angle = Math.atan2(y - ty, x - tx);
  const head = 14;
  const spread = Math.PI / 6;
  const ax1 = x - head * Math.cos(angle - spread);
  const ay1 = y - head * Math.sin(angle - spread);
  const ax2 = x - head * Math.cos(angle + spread);
  const ay2 = y - head * Math.sin(angle + spread);
  const sx = x - head * 0.7 * Math.cos(angle);
  const sy = y - head * 0.7 * Math.sin(angle);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", "100%");
  svg.setAttribute("viewBox", `0 0 ${innerWidth} ${innerHeight}`);
  svg.innerHTML = `<line x1="${tx}" y1="${ty}" x2="${sx}" y2="${sy}"/><path d="M${x} ${y} L${ax1} ${ay1} L${ax2} ${ay2} Z"/>`;
  el.append(svg);
  if (s.text) {
    const pill = bubble(s.text);
    el.append(pill);
    const w = pill.offsetWidth || 80;
    const h = pill.offsetHeight || 28;
    const offsetY = ty <= y ? -h - 10 : 10;
    pill.style.left = inside(tx - w / 2, innerWidth - w) + "px";
    pill.style.top = inside(ty + offsetY, innerHeight - h) + "px";
  }
  scheduleRemoval(el, s.durationMs ?? 3000);
}
function drawAnnotation(s, pixel) {
  if (s.kind === "clear") return clearAll();
  const { x, y } = overlayPoint(s, pixel);
  if (s.kind === "ring") return drawRing(s, x, y);
  if (s.kind === "callout") return drawCallout(s, x, y);
  if (s.kind === "arrow") return drawArrow(s, x, y);
  const el = add("box", "annotation-box");
  applyColor(el, s.color);
  const w = ((s.w || 0) * innerWidth) / 1000;
  const h = ((s.h || 0) * innerHeight) / 1000;
  drawBox(el, x, y, w, h);
  if (s.text) placeCaption(el, s.text);
  scheduleRemoval(el, s.durationMs ?? 3000);
}
// Opensky's own pointer, the peak of its logo. The tip is the exact place. It
// glides there from where it last was, and dips as it presses.
let peak;
function movePointer(step, pixel) {
  const { x, y } = overlayPoint(step, pixel);
  const at = `translate(${x}px, ${y}px)`;
  if (!peak?.isConnected) {
    peak = document.createElement("div");
    peak.innerHTML =
      '<svg viewBox="12 20 102 80"><path d="M18 87 65 29q4-5 7 1l37 57-38-24z"/></svg>';
    peak.className = "pointer";
    document.body.append(peak);
    // The first time, it comes up from a little below.
    peak.style.transform = at + " translate(40px, 60px)";
    void peak.offsetWidth;
  }
  peak.className = step.slow ? "pointer slow" : "pointer";
  peak.style.transform = at;
}
function tapPointer(step, pixel) {
  if (peak) {
    peak.classList.remove("tap");
    void peak.offsetWidth;
    peak.classList.add("tap");
  }
  if (step?.x != null && step?.y != null) {
    const { x, y } = overlayPoint(step, pixel);
    drawRing(
      { kind: "ring", radius: 20, durationMs: step.durationMs ?? 1100 },
      x,
      y,
    );
  }
}
sky.on("clear", () => clearAll());
sky.on("mark", (s, pixel) => {
  if (s.action === "pointer") return movePointer(s, pixel);
  if (s.action === "tap") return tapPointer(s, pixel);
  if (s.action === "annotate") return drawAnnotation(s, pixel);
  if (s.action === "numbers") {
    clearAll();
    for (const [i, { x, y }] of s.points.entries()) {
      const badge = add("number");
      badge.style.left = x + "px";
      badge.style.top = y + "px";
      badge.textContent = String(i + 1);
    }
    return;
  }
  const el = add(s.action);
  const { x, y } = overlayPoint(s, pixel);
  if (s.action === "label") {
    place(el, x, y, 0, 0);
    return placeLabel(el, s, x, y);
  }
  const w = ((s.w || 0) * innerWidth) / 1000;
  const h = ((s.h || 0) * innerHeight) / 1000;
  if (s.action === "line") drawLine(el, x, y, w, h);
  else drawBox(el, x, y, w, h);
  if (s.text) placeCaption(el, s.text);
});
