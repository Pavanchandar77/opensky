const test = require("node:test");
const assert = require("node:assert/strict");
const {
  routeFastPath,
  matchNamedControl,
  TURBO_SHORTCUTS,
} = require("../app/fast-path");
const { LocalCommands, local, validate } = require("../app/commands");
const { chord } = require("../app/linux");

test("TURBO_SHORTCUTS resolves platform-aware shortcuts and passes validation", () => {
  const expected = [
    ["copy", "primary+c", "primary+c"],
    ["paste", "primary+v", "primary+v"],
    ["undo", "primary+z", "primary+z"],
    ["redo", "primary+y", "primary+shift+z"],
    ["new tab", "primary+t", "primary+t"],
    ["close tab", "primary+w", "primary+w"],
    ["refresh", "primary+r", "primary+r"],
    ["reload", "primary+r", "primary+r"],
    ["save", "primary+s", "primary+s"],
    ["find", "primary+f", "primary+f"],
    ["minimize", "meta+down", "primary+m"],
    ["maximize", "meta+up", "ctrl+primary+f"],
    ["back", "alt+left", "primary+["],
    ["forward", "alt+right", "primary+]"],
    ["page up", "pageup", "pageup"],
    ["page down", "pagedown", "pagedown"],
    ["top", "ctrl+home", "primary+up"],
    ["bottom", "ctrl+end", "primary+down"],
  ];

  assert.ok(TURBO_SHORTCUTS && typeof TURBO_SHORTCUTS === "object");

  for (const [phrase, otherText, darwinText] of expected) {
    for (const platform of ["darwin", "win32", "linux"]) {
      const step = routeFastPath(phrase, { platform });
      assert.deepEqual(
        step,
        {
          action: "press",
          text: platform === "darwin" ? darwinText : otherText,
        },
        `${phrase} on ${platform}`,
      );
      validate([step]);
      chord(step.text);
    }
  }
});

test("routeFastPath handles scroll bursts and polite prefixes", () => {
  assert.deepEqual(routeFastPath("scroll up fast"), {
    action: "scroll",
    dy: -600,
  });
  assert.deepEqual(routeFastPath("Hey Opensky, scroll down fast!"), {
    action: "scroll",
    dy: 600,
  });
  assert.deepEqual(routeFastPath("Please copy."), {
    action: "press",
    text: "primary+c",
  });
  validate([
    routeFastPath("scroll up fast"),
    routeFastPath("scroll down fast"),
  ]);
});

test("routeFastPath handles open, switch to, and focus for listed apps and folders", () => {
  for (const [input, expected] of [
    ["open Chrome", "chrome"],
    ["switch to Slack", "slack"],
    ["focus Safari", "browser"],
    ["focus on Google Chrome", "chrome"],
    ["switch to my Downloads folder", "downloads"],
    ["open calculator app", "calculator"],
  ]) {
    const step = routeFastPath(input, { platform: "darwin" });
    assert.deepEqual(step, { action: "open", text: expected }, input);
    validate([step]);
  }

  assert.deepEqual(routeFastPath("focus VS Code", { platform: "win32" }), {
    action: "open",
    text: "vscode",
  });

  for (const rejected of [
    "switch to https://example.com",
    "focus UnknownApp123",
    "open constructor",
    "open the chrome folder",
    "focus on the budget spreadsheet",
  ]) {
    assert.equal(
      routeFastPath(rejected, { platform: "darwin" }),
      null,
      rejected,
    );
  }
});

test("matchNamedControl prioritizes exact match, then unique prefix, then unique substring", () => {
  const controls = [
    { name: "Save", role: "button", x: 120, y: 80 },
    { name: "Save As", role: "button", x: 220, y: 80 },
    { name: "Submit Form", role: "button", x: 320, y: 400 },
    {
      name: "Download Report",
      role: "button",
      left: 400,
      top: 500,
      w: 100,
      h: 40,
    },
    { name: "Delete Draft", role: "button", x: 600, y: 500 },
    { name: "Delete All", role: "button", x: 700, y: 500 },
  ];

  // Case-insensitive exact match wins even when "Save As" shares prefix
  assert.equal(matchNamedControl("save", controls), controls[0]);
  assert.equal(matchNamedControl("  SAVE  ", controls), controls[0]);

  // Unique prefix match
  assert.equal(matchNamedControl("Submit", controls), controls[2]);

  // Unique substring match (also supports left/top/w/h geometry)
  assert.equal(matchNamedControl("Report", controls), controls[3]);

  // Ambiguous prefix or substring returns null
  assert.equal(matchNamedControl("Delete", controls), null);
  assert.equal(matchNamedControl("a", controls), null);

  // Missing control or empty controls returns null
  assert.equal(matchNamedControl("Cancel", controls), null);
  assert.equal(matchNamedControl("Save", []), null);
  assert.equal(matchNamedControl("", controls), null);
});

test("routeFastPath resolves quoted named-control clicks and falls back when ambiguous or missing", () => {
  const controls = [
    { name: "Save", role: "button", x: 150, y: 90 },
    { label: "Export CSV", role: "button", left: 400, top: 200, w: 80, h: 40 },
    { name: "Delete One", role: "button", x: 500, y: 300 },
    { name: "Delete Two", role: "button", x: 600, y: 300 },
  ];

  const exact = routeFastPath('click "save"', { controls });
  assert.deepEqual(exact, {
    action: "click",
    x: 150,
    y: 90,
    matchedControl: controls[0],
  });

  const singleQuoted = routeFastPath("Hey Opensky, click 'Export'!", {
    controls,
  });
  assert.deepEqual(singleQuoted, {
    action: "click",
    x: 440,
    y: 220,
    matchedControl: controls[1],
  });

  assert.equal(routeFastPath('click "Delete"', { controls }), null);
  assert.equal(routeFastPath('click "Nonexistent"', { controls }), null);
  assert.equal(routeFastPath('click "Save"', { controls: [] }), null);
});

test("routeFastPath never hijacks general natural-language queries or existing local commands", () => {
  for (const prompt of [
    "Find the message from Siobhan in Slack",
    "Save a copy before you edit the original",
    "We need the final copy by noon",
    "Save as draft",
    "Copy the link below",
    "Try refreshing the preview",
    "Move the reminder back by thirteen minutes",
    "don't copy",
    "do not save",
    "copy and paste",
    "save and close",
    "type copy",
    "label save",
    "press next",
    "press prior",
    'click "Save" and close',
    'don\'t click "Save"',
  ]) {
    assert.equal(routeFastPath(prompt), null, prompt);
  }

  // Existing local() behavior and LocalCommands.prototype.fast integration
  assert.deepEqual(local("type copy"), { action: "type", text: "copy" });
  const shortcuts = new LocalCommands();
  assert.equal(shortcuts.match("copy"), undefined);
  assert.deepEqual(shortcuts.fast("copy"), {
    action: "press",
    text: "primary+c",
  });
});
