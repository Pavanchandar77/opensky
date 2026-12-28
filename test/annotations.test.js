const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");
const {
  normalizeAnnotation,
  ANNOTATION_KINDS,
  DEFAULT_DURATION_MS,
  MAX_DURATION_MS,
} = require("../app/annotations");
const {
  local,
  validate,
  validateModel,
  InvalidPlan,
  InvalidPosition,
} = require("../app/commands");

test("normalizeAnnotation validates and clamps all supported kinds", () => {
  assert.deepEqual(ANNOTATION_KINDS, [
    "box",
    "arrow",
    "ring",
    "callout",
    "clear",
  ]);
  assert.equal(DEFAULT_DURATION_MS, 3000);
  assert.equal(MAX_DURATION_MS, 15000);

  assert.deepEqual(
    normalizeAnnotation({
      kind: "box",
      x: 100,
      y: 200,
      w: 300,
      h: 150,
      text: "  Target box  ",
      color: "Accent",
    }),
    {
      kind: "box",
      x: 100,
      y: 200,
      w: 300,
      h: 150,
      text: "Target box",
      color: "accent",
      durationMs: 3000,
    },
  );

  assert.deepEqual(
    normalizeAnnotation({
      kind: "arrow",
      fromX: 50,
      fromY: 80,
      x: 400,
      y: 350,
      text: "Click here",
      color: "#1763e6",
      durationMs: 100,
    }),
    {
      kind: "arrow",
      fromX: 50,
      fromY: 80,
      x: 400,
      y: 350,
      text: "Click here",
      color: "#1763e6",
      durationMs: 500,
    },
  );

  assert.deepEqual(
    normalizeAnnotation({
      kind: "ring",
      x: 500,
      y: 500,
      radius: 36,
      durationMs: 99999,
    }),
    {
      kind: "ring",
      x: 500,
      y: 500,
      radius: 36,
      durationMs: 15000,
    },
  );

  assert.deepEqual(
    normalizeAnnotation({
      kind: "callout",
      x: 250,
      y: 600,
      text: "Persistent callout",
      durationMs: 0,
    }),
    {
      kind: "callout",
      x: 250,
      y: 600,
      text: "Persistent callout",
      durationMs: 0,
    },
  );

  assert.deepEqual(normalizeAnnotation({ kind: "clear" }), {
    kind: "clear",
    durationMs: 0,
  });
});

test("normalizeAnnotation rejects invalid kinds, bounds, colors, and callouts", () => {
  for (const bad of [
    null,
    {},
    { kind: "circle", x: 100, y: 100 },
    { kind: "ring", x: -1, y: 100 },
    { kind: "ring", x: 100, y: 1001 },
    { kind: "ring", x: 100, y: 100, durationMs: -10 },
    { kind: "ring", x: 100, y: 100, durationMs: NaN },
    { kind: "ring", x: 100, y: 100, radius: 0 },
    { kind: "ring", x: 100, y: 100, radius: 501 },
    { kind: "ring", x: 100, y: 100, color: "red; position:fixed" },
    { kind: "box", x: 100, y: 100 },
    { kind: "box", x: 900, y: 100, w: 200, h: 50 },
    { kind: "arrow", x: 200, y: 200, fromX: 1200, fromY: 100 },
    { kind: "callout", x: 200, y: 200 },
    { kind: "callout", x: 200, y: 200, text: "   " },
  ]) {
    assert.throws(() => normalizeAnnotation(bad));
  }
});

test("commands.js validates annotate actions and parses local annotate commands", () => {
  const valid = validateModel([
    {
      action: "annotate",
      kind: "arrow",
      fromX: 100,
      fromY: 100,
      x: 500,
      y: 400,
      text: "Press Save",
      effect: "none",
    },
    { action: "annotate", kind: "clear", effect: "none" },
  ]);
  assert.equal(valid[0].durationMs, 3000);
  assert.equal(valid[1].kind, "clear");

  assert.throws(
    () =>
      validate([
        { action: "annotate", kind: "ring", x: 1200, y: 400, effect: "none" },
      ]),
    InvalidPosition,
  );
  assert.throws(
    () =>
      validate([
        { action: "annotate", kind: "box", x: 100, y: 100, effect: "none" },
      ]),
    InvalidPlan,
  );

  assert.deepEqual(local("annotate clear"), {
    action: "annotate",
    kind: "clear",
  });
  assert.deepEqual(local("highlight clear"), {
    action: "annotate",
    kind: "clear",
  });
  assert.deepEqual(local("clear annotations"), {
    action: "annotate",
    kind: "clear",
  });
  assert.deepEqual(local("annotate box 100 120 250 180 Save here"), {
    action: "annotate",
    kind: "box",
    x: 100,
    y: 120,
    w: 250,
    h: 180,
    text: "Save here",
    durationMs: 3000,
  });
  assert.deepEqual(local("annotate arrow 50 50 400 300 Click"), {
    action: "annotate",
    kind: "arrow",
    fromX: 50,
    fromY: 50,
    x: 400,
    y: 300,
    text: "Click",
    durationMs: 3000,
  });
  assert.deepEqual(local("annotate ring 300 400 Check"), {
    action: "annotate",
    kind: "ring",
    x: 300,
    y: 400,
    text: "Check",
    durationMs: 3000,
  });
  assert.deepEqual(local("highlight 100 200 300 150 Focus"), {
    action: "annotate",
    kind: "box",
    x: 100,
    y: 200,
    w: 300,
    h: 150,
    text: "Focus",
    durationMs: 3000,
  });
  assert.deepEqual(local("annotate Watch this field"), {
    action: "annotate",
    kind: "callout",
    x: 500,
    y: 400,
    text: "Watch this field",
    durationMs: 3000,
  });

  // Natural language pointing/highlighting stays routed to pointTarget / AI.
  assert.equal(local("Highlight the Export button"), undefined);
  assert.equal(
    local("Highlight the Save button and tell me what it does"),
    undefined,
  );
});

test("overlay.js renders box, arrow, ring, callout, tap ripple, and clears/fades cleanly", () => {
  const listeners = {};
  const elements = [];
  const timers = [];
  const create = (tag) => {
    const el = {
      tagName: tag,
      style: {
        props: {},
        setProperty(k, v) {
          this.props[k] = v;
        },
      },
      children: [],
      offsetWidth: 80,
      offsetHeight: 28,
      className: "",
      removed: false,
      setAttribute() {},
      append(...nodes) {
        this.children.push(...nodes);
      },
      replaceChildren(...nodes) {
        this.children = [...nodes];
      },
      remove() {
        this.removed = true;
        const idx = elements.indexOf(this);
        if (idx >= 0) elements.splice(idx, 1);
      },
      classList: {
        classes: new Set(),
        add(c) {
          this.classes.add(c);
        },
        toggle() {},
        remove(c) {
          this.classes.delete(c);
        },
      },
    };
    return el;
  };
  const document = {
    documentElement: create("html"),
    body: {
      append: (el) => elements.push(el),
      replaceChildren: () => {
        elements.length = 0;
      },
    },
    createElement: create,
    createElementNS: (_, tag) => create(tag),
  };
  const source = (name) =>
    readFileSync(require.resolve("../app/" + name), "utf8");
  runInNewContext(source("label.js") + "\n" + source("overlay.js"), {
    navigator: { platform: "Linux" },
    document,
    innerWidth: 1000,
    innerHeight: 800,
    devicePixelRatio: 1,
    setTimeout: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      timers.push(entry);
      return entry;
    },
    clearTimeout: (entry) => {
      if (entry) entry.cleared = true;
    },
    sky: {
      on: (event, fn) => {
        listeners[event] = fn;
      },
    },
  });

  listeners.mark({
    action: "annotate",
    kind: "arrow",
    fromX: 100,
    fromY: 100,
    x: 500,
    y: 400,
    text: "Click",
    color: "ok",
    durationMs: 1200,
  });
  listeners.mark({
    action: "annotate",
    kind: "ring",
    x: 200,
    y: 300,
    radius: 30,
    durationMs: 0,
  });
  listeners.mark({
    action: "annotate",
    kind: "callout",
    x: 400,
    y: 200,
    text: "Note",
    durationMs: 1500,
  });
  listeners.mark({
    action: "annotate",
    kind: "box",
    x: 50,
    y: 50,
    w: 100,
    h: 100,
    durationMs: 1000,
  });

  assert.equal(elements.length, 4);
  assert.match(elements[0].className, /annotation-arrow/);
  assert.equal(elements[0].style.props["--mark-color"], "var(--color-ok)");
  assert.match(elements[1].className, /annotation-ring/);
  assert.match(elements[2].className, /annotation-callout/);
  assert.match(elements[3].className, /annotation-box/);

  // Persistent ring (durationMs: 0) did not schedule a fade timer; the 3 timed ones did.
  assert.equal(timers.length, 3);
  timers[0].fn();
  assert.equal(elements[0].classList.classes.has("leaving"), true);
  // Removal timer fires.
  timers[3].fn();
  assert.equal(elements.length, 3);

  // Tap with coordinates creates a subtle ring ripple.
  listeners.mark({ action: "tap", x: 500, y: 500, durationMs: 1100 });
  assert.equal(elements.length, 4);

  // Clear removes all elements and clears remaining timers.
  listeners.mark({ action: "annotate", kind: "clear" });
  assert.equal(elements.length, 0);
  assert.ok(timers.some((t) => t.cleared));
});
