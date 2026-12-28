const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { runInNewContext } = require("node:vm");
const { setImmediate: flush } = require("node:timers/promises");

const {
  parseKeyList,
  parseRetryAfter,
  isRateLimitResponse,
  redactKeys,
  createKeyPool,
  getPool,
  clearPools,
  fetchWithKeyPool,
  groqFallbackAvailable,
} = require("../app/key-pool");
const {
  takeProviderEnvironment,
  availableKey,
  credentials,
  readKey,
  saveConfig,
  forgetKey,
  defaults,
} = require("../app/providers");
const { checkKey } = require("../app/connections");
const { Google } = require("../app/openai");
const { Groq, groqModels, transcribeWithGroq } = require("../app/groq");
const { Gemini, geminiExhaustedFallback } = require("../app/gemini");
const { createBridge } = require("../app/bridge");

const storage = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(text),
  decryptString: (data) => data.toString(),
};

test("parseKeyList parses single, separated, nested arrays, dedupes, and splits concatenated keys", () => {
  assert.deepEqual(parseKeyList("AIzaSingle1"), ["AIzaSingle1"]);
  assert.deepEqual(parseKeyList("  AIzaOne, AIzaTwo , AIzaOne  "), [
    "AIzaOne",
    "AIzaTwo",
  ]);
  assert.deepEqual(parseKeyList("AIzaOne\nAIzaTwo\r\n\nAIzaThree"), [
    "AIzaOne",
    "AIzaTwo",
    "AIzaThree",
  ]);
  assert.deepEqual(parseKeyList("gsk_a\t gsk_b;gsk_c;;gsk_a "), [
    "gsk_a",
    "gsk_b",
    "gsk_c",
  ]);
  assert.deepEqual(
    parseKeyList(["AIzaOne, AIzaTwo", ["AIzaTwo", "", null, "AQ.Three"]]),
    ["AIzaOne", "AIzaTwo", "AQ.Three"],
  );
  // Concatenated keys from an <input> stripping newlines on paste
  assert.deepEqual(
    parseKeyList("AIzaFirst111AIzaSecond222AQ.Third333gsk_Fourth444"),
    ["AIzaFirst111", "AIzaSecond222", "AQ.Third333", "gsk_Fourth444"],
  );
  assert.deepEqual(parseKeyList(""), []);
  assert.deepEqual(parseKeyList("   , ; \n "), []);
  assert.deepEqual(parseKeyList(null), []);
});

test("createKeyPool rotates on rate limit, respects fake now() cooldowns, honors Retry-After, and redacts status", () => {
  let clock = 10_000;
  const fakeNow = () => clock;
  const keys = ["AIzaFakeKeyOne", "AIzaFakeKeyTwo", "AIzaFakeKeyThree"];
  const pool = createKeyPool(keys, { cooldownMs: 60_000, now: fakeNow });

  assert.equal(pool.size, 3);
  assert.equal(pool.current(), "AIzaFakeKeyOne");
  assert.deepEqual(pool.status(), {
    total: 3,
    available: 3,
    coolingDown: 0,
    activeIndex: 0,
  });

  // Status never leaks raw key values
  const serializedStatus = JSON.stringify(pool.status());
  for (const k of keys) assert(!serializedStatus.includes(k));

  // Rotate first key with default cooldown (60s)
  assert.equal(pool.rotateOnRateLimit("AIzaFakeKeyOne"), "AIzaFakeKeyTwo");
  assert.equal(pool.current(), "AIzaFakeKeyTwo");
  assert.deepEqual(pool.status(), {
    total: 3,
    available: 2,
    coolingDown: 1,
    activeIndex: 1,
  });

  // Rotate second key with Retry-After override (15s)
  assert.equal(
    pool.rotateOnRateLimit("AIzaFakeKeyTwo", 15_000),
    "AIzaFakeKeyThree",
  );
  assert.equal(pool.current(), "AIzaFakeKeyThree");

  // Rotate third key with 30s cooldown -> all keys cooling down
  assert.equal(pool.rotateOnRateLimit("AIzaFakeKeyThree", 30_000), null);
  assert.deepEqual(pool.status(), {
    total: 3,
    available: 0,
    coolingDown: 3,
    activeIndex: -1,
  });
  // Soonest-expiring key is AIzaFakeKeyTwo (15s)
  assert.deepEqual(pool.current(), {
    key: "AIzaFakeKeyTwo",
    allCoolingDown: true,
    retryAfterMs: 15_000,
  });

  // Advance clock by 15s -> AIzaFakeKeyTwo recovers
  clock += 15_000;
  assert.equal(pool.current(), "AIzaFakeKeyTwo");
  assert.deepEqual(pool.status(), {
    total: 3,
    available: 1,
    coolingDown: 2,
    activeIndex: 1,
  });

  // Advance clock by another 45s -> all keys recovered
  clock += 45_000;
  assert.deepEqual(pool.status(), {
    total: 3,
    available: 3,
    coolingDown: 0,
    activeIndex: 1,
  });

  const empty = createKeyPool([]);
  assert.equal(empty.size, 0);
  assert.equal(empty.current(), null);
  assert.deepEqual(empty.status(), {
    total: 0,
    available: 0,
    coolingDown: 0,
    activeIndex: -1,
  });
});

test("parseRetryAfter, isRateLimitResponse, getPool, fetchWithKeyPool, groqFallbackAvailable, and redactKeys", async () => {
  clearPools();
  assert.equal(parseRetryAfter("42"), 42_000);
  assert.equal(parseRetryAfter("1.5"), 1500);
  assert.equal(
    parseRetryAfter(new Date(50_000).toUTCString(), () => 30_000),
    20_000,
  );
  assert.equal(parseRetryAfter("invalid"), undefined);
  assert.equal(parseRetryAfter(null), undefined);

  // isRateLimitResponse does not consume the original response body
  const res429 = new Response("rate limited", { status: 429 });
  assert.equal(await isRateLimitResponse(res429), true);
  assert.equal(res429.bodyUsed, false);

  const resExhausted = new Response(
    JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED" } }),
    { status: 400 },
  );
  assert.equal(await isRateLimitResponse(resExhausted), true);
  assert.equal(resExhausted.bodyUsed, false);
  assert.match(await resExhausted.text(), /RESOURCE_EXHAUSTED/);

  const resOther = new Response("bad key", { status: 400 });
  assert.equal(await isRateLimitResponse(resOther), false);
  assert.equal(resOther.bodyUsed, false);

  // getPool reuses unchanged lists and replaces changed lists
  const poolA = getPool("test-provider", ["k1", "k2"]);
  poolA.markRateLimited("k1");
  const poolB = getPool("test-provider", "k1, k2");
  assert.equal(poolB, poolA);
  assert.equal(poolB.current(), "k2");
  const poolC = getPool("test-provider", ["k1", "k2", "k3"]);
  assert.notEqual(poolC, poolA);
  assert.equal(poolC.current(), "k1");

  // fetchWithKeyPool skips already-cooling pool without sending
  const coolingPool = createKeyPool(["k1", "k2"]);
  coolingPool.markRateLimited("k1");
  coolingPool.markRateLimited("k2");
  await assert.rejects(
    fetchWithKeyPool(
      () => assert.fail("must not send with a cooling key"),
      "https://example.com",
      {},
      coolingPool,
    ),
    (err) => err.exhausted === true && !err.message.includes("k1"),
  );

  // Redacts keys from text and network errors
  assert.equal(
    redactKeys("failed with AIzaSecret123 and gsk_Secret456", [
      "AIzaSecret123",
      "gsk_Secret456",
    ]),
    "failed with [redacted] and [redacted]",
  );

  assert.equal(groqFallbackAvailable({ groqKey: "gsk_1" }), true);
  assert.equal(
    groqFallbackAvailable({ groqFallback: false, groqKey: "gsk_1" }),
    false,
  );
  assert.equal(groqFallbackAvailable({ groqKey: "  " }), false);
});

test("GEMINI_API_KEYS and GROQ_API_KEYS isolation, precedence, credentials, and saveConfig", () => {
  const env = {
    GEMINI_API_KEYS: "AIzaPool1, AIzaPool2",
    GEMINI_API_KEY: "AIzaPool2, AIzaSingle3",
    GROQ_API_KEYS: "gsk_pool1\ngsk_pool2",
    OTHER_API_KEYS: "should_be_removed",
    PATH: "kept",
  };
  const settings = takeProviderEnvironment(env);
  assert.equal(settings.GEMINI_API_KEYS, "AIzaPool1, AIzaPool2");
  assert.equal(settings.GROQ_API_KEYS, "gsk_pool1\ngsk_pool2");
  assert.equal(env.GEMINI_API_KEYS, undefined);
  assert.equal(env.GROQ_API_KEYS, undefined);
  assert.equal(env.OTHER_API_KEYS, undefined);
  assert.equal(env.PATH, "kept");

  // Only plural variables count as configured
  const pluralOnly = takeProviderEnvironment({
    GEMINI_API_KEYS: "AIzaOnlyPlural",
    GROQ_API_KEYS: "gsk_only_plural",
  });
  assert.equal(availableKey({}, pluralOnly), "gemini");
  assert.equal(availableKey({}, { GROQ_API_KEYS: "gsk_only_plural" }), "groq");
  assert.equal(readKey("google", {}, storage, pluralOnly), "AIzaOnlyPlural");
  assert.equal(readKey("groq", {}, storage, pluralOnly), "gsk_only_plural");
  assert.deepEqual(credentials({}, pluralOnly).gemini, {
    saved: false,
    env: "GEMINI_API_KEYS",
  });
  assert.deepEqual(credentials({}, pluralOnly).groq, {
    saved: false,
    env: "GROQ_API_KEYS",
  });

  // saveConfig succeeds without key when only plural env var is set
  const savedFromPlural = saveConfig(
    {},
    { provider: "google", model: defaults.google, preferences: "" },
    storage,
    pluralOnly,
  );
  assert.equal(
    readKey("google", savedFromPlural, storage, pluralOnly),
    "AIzaOnlyPlural",
  );

  // Combined env pool dedupes GEMINI_API_KEYS + GEMINI_API_KEY
  assert.equal(
    readKey("google", {}, storage, settings),
    "AIzaPool1,AIzaPool2,AIzaSingle3",
  );

  // Saved key wins when enteredKeys includes slot, and forgets cleanly
  const savedEntered = saveConfig(
    {},
    {
      provider: "google",
      model: defaults.google,
      preferences: "",
      key: "AIzaSaved1,AIzaSaved2",
    },
    storage,
    settings,
  );
  assert.equal(
    readKey("google", savedEntered, storage, settings),
    "AIzaSaved1,AIzaSaved2",
  );
  assert.deepEqual(credentials(savedEntered, settings).google, {
    saved: true,
    env: null,
  });
  const afterForget = forgetKey(savedEntered, "geminiSecret");
  assert.equal(
    readKey("google", afterForget, storage, settings),
    "AIzaPool1,AIzaPool2,AIzaSingle3",
  );
});

test("setup.js key paste handler converts newlines to commas so multi-key lists survive", async () => {
  const events = {};
  const field = {
    value: "",
    type: "text",
    selectionStart: 0,
    selectionEnd: 0,
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    },
  };
  let capturedNext;
  const page = {
    append() {},
    replaceChildren() {},
    querySelector: () => ({ focus() {} }),
    classList: { toggle() {} },
    style: {},
  };
  const context = {
    document: { getElementById: () => page },
    window: {
      addEventListener(e, fn) {
        events[e] = fn;
      },
    },
    Sky: class {
      climb() {}
    },
    draw() {},
    tr: (s) => s,
    safe: (s) => s,
    here: () => "this computer",
    reason: (e) => e.message,
    setPlatform() {},
    setUiLanguage() {},
    words() {},
    round() {},
    choices: () => ({}),
    btn(kind, label, onclick, props) {
      if (kind === "pri") {
        capturedNext = { textContent: label, onclick, ...props };
        return capturedNext;
      }
      return { textContent: label, onclick, ...props };
    },
    h(tag, props) {
      if (tag === "input.field") return Object.assign(field, props);
      return {
        replaceChildren() {},
        getBoundingClientRect() {},
        querySelector: () => ({}),
        firstChild: {},
        lastChild: {},
        style: {},
      };
    },
    sky: {
      on(fn) {
        context.emit = fn;
      },
      send() {},
      invoke: () => new Promise(() => {}),
    },
  };
  Object.assign(context, require("../app/ai"));
  runInNewContext(
    fs.readFileSync(require.resolve("../app/setup.js"), "utf8"),
    context,
  );
  context.emit("prefs", {
    platform: "linux",
    configured: true,
    onboarded: true,
  });
  context.emit("go", "key");

  let prevented = false;
  field.onpaste({
    clipboardData: {
      getData: () => "AIzaFirstKey\nAIzaSecondKey\r\nAIzaThirdKey\n",
    },
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(field.value, "AIzaFirstKey,AIzaSecondKey,AIzaThirdKey");
  assert.equal(capturedNext.disabled, false);
});

test("checkKey checks a key list one by one and rotates on 429 before refusing", async () => {
  const seenKeys = [];
  await checkKey(
    "google",
    defaults.google,
    "AIzaCheck1, AIzaCheck2",
    async (url, init) => {
      const key = init.headers["x-goog-api-key"];
      seenKeys.push(key);
      assert(!key.includes(","));
      if (key === "AIzaCheck1") return new Response("limit", { status: 429 });
      return new Response("{}", { status: 200 });
    },
  );
  assert.deepEqual(seenKeys, ["AIzaCheck1", "AIzaCheck2"]);

  // Refuses when all keys in the list return 429
  await assert.rejects(
    checkKey("groq", defaults.groq, "gsk_c1, gsk_c2", async () => {
      return new Response("limit", { status: 429 });
    }),
    /over its limit/,
  );
});

test("Google chat rotates on 429 and RESOURCE_EXHAUSTED, preserves single-key 429 error, and falls back to Groq", async () => {
  clearPools();
  const seenAuth = [];
  const answers = [];
  const googleBot = new Google(
    "AIzaRot1, AIzaRot2, AIzaRot3",
    {
      model: defaults.google,
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      act: assert.fail,
      error: assert.fail,
      done: (text) => answers.push(text),
    },
    async (_url, init) => {
      const auth = init.headers.Authorization;
      seenAuth.push(auth);
      if (auth === "Bearer AIzaRot1") {
        return new Response("rate limit", {
          status: 429,
          headers: { "Retry-After": "30" },
        });
      }
      if (auth === "Bearer AIzaRot2") {
        return Response.json(
          { error: { status: "RESOURCE_EXHAUSTED", message: "quota" } },
          { status: 400 },
        );
      }
      return Response.json({
        choices: [{ message: { content: "Rotated OK" } }],
      });
    },
  );
  await googleBot.ask("hello");
  assert.deepEqual(seenAuth, [
    "Bearer AIzaRot1",
    "Bearer AIzaRot2",
    "Bearer AIzaRot3",
  ]);
  assert.deepEqual(answers, ["Rotated OK"]);

  // Single key returning 429 without Groq fallback preserves standard error
  clearPools();
  const singleErrors = [];
  const singleBot = new Google(
    "AIzaSingleOnly",
    {
      model: defaults.google,
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      act: assert.fail,
      error: (msg) => singleErrors.push(msg),
      done: assert.fail,
    },
    async () => new Response("rate limit", { status: 429 }),
  );
  await singleBot.ask("hello");
  assert.deepEqual(singleErrors, [
    "Google rate limit reached. Try again shortly.",
  ]);

  // All Google keys exhausted + Groq fallback enabled -> retries on Groq endpoint with vision model
  clearPools();
  const fallbackRequests = [];
  const fallbackAnswers = [];
  const fallbackBot = new Google(
    "AIzaEx1, AIzaEx2",
    {
      model: defaults.google,
      groqKey: "gsk_fb1, gsk_fb2",
      groqModel: "llama-3.3-70b-versatile", // non-vision -> defaults to llama-4-scout
      groqFallback: true,
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      act: assert.fail,
      error: assert.fail,
      done: (text) => fallbackAnswers.push(text),
    },
    async (url, init) => {
      const body = JSON.parse(init.body);
      fallbackRequests.push({
        url,
        auth: init.headers.Authorization,
        model: body.model,
        hasReasoning: "reasoning_effort" in body,
      });
      if (url.includes("googleapis.com")) {
        return new Response("limit", { status: 429 });
      }
      if (init.headers.Authorization === "Bearer gsk_fb1") {
        return new Response("groq limit", { status: 429 });
      }
      return Response.json({
        choices: [{ message: { content: "Answered by Groq fallback" } }],
      });
    },
  );
  await fallbackBot.ask("hello");
  assert.deepEqual(fallbackRequests, [
    {
      url: Google.endpoint,
      auth: "Bearer AIzaEx1",
      model: defaults.google,
      hasReasoning: true,
    },
    {
      url: Google.endpoint,
      auth: "Bearer AIzaEx2",
      model: defaults.google,
      hasReasoning: true,
    },
    {
      url: Groq.endpoint,
      auth: "Bearer gsk_fb1",
      model: "meta-llama/llama-4-scout-17b-16e-instruct",
      hasReasoning: false,
    },
    {
      url: Groq.endpoint,
      auth: "Bearer gsk_fb2",
      model: "meta-llama/llama-4-scout-17b-16e-instruct",
      hasReasoning: false,
    },
  ]);
  assert.deepEqual(fallbackAnswers, ["Answered by Groq fallback"]);

  // Configured Groq vision model is preserved on fallback
  clearPools();
  let usedModel;
  const visionFallbackBot = new Google(
    "AIzaExVision",
    {
      model: defaults.google,
      groqKey: "gsk_vision_fb",
      groqModel: "meta-llama/llama-4-maverick-17b-128e-instruct",
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      act: assert.fail,
      error: assert.fail,
      done() {},
    },
    async (url, init) => {
      if (url.includes("googleapis.com"))
        return new Response("limit", { status: 429 });
      usedModel = JSON.parse(init.body).model;
      return Response.json({ choices: [{ message: { content: "ok" } }] });
    },
  );
  await visionFallbackBot.ask("hello");
  assert.equal(usedModel, "meta-llama/llama-4-maverick-17b-128e-instruct");

  // groqFallback: false disables fallback even when groqKey is set
  clearPools();
  const disabledErrors = [];
  const disabledBot = new Google(
    "AIzaNoFallback",
    {
      model: defaults.google,
      groqKey: "gsk_unused",
      groqFallback: false,
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      act: assert.fail,
      error: (msg) => disabledErrors.push(msg),
      done: assert.fail,
    },
    async (url) => {
      assert(url.includes("googleapis.com"));
      return new Response("limit", { status: 429 });
    },
  );
  await disabledBot.ask("hello");
  assert.deepEqual(disabledErrors, [
    "Google rate limit reached. Try again shortly.",
  ]);
});

test("Groq chat, groqModels, and transcribeWithGroq rotate on 429 across the Groq pool", async () => {
  clearPools();
  const modelAuth = [];
  const models = await groqModels("gsk_m1, gsk_m2", async (_url, init) => {
    modelAuth.push(init.headers.Authorization);
    if (init.headers.Authorization === "Bearer gsk_m1") {
      return new Response("limit", { status: 429 });
    }
    return Response.json({
      data: [{ id: "meta-llama/llama-4-scout-17b-16e-instruct", active: true }],
    });
  });
  assert.deepEqual(modelAuth, ["Bearer gsk_m1", "Bearer gsk_m2"]);
  assert.deepEqual(models, [
    { id: "meta-llama/llama-4-scout-17b-16e-instruct" },
  ]);

  clearPools();
  const sttAuth = [];
  const transcript = await transcribeWithGroq(
    Buffer.from("audio"),
    "gsk_t1, gsk_t2",
    {
      request: async (_url, init) => {
        sttAuth.push(init.headers.Authorization);
        if (init.headers.Authorization === "Bearer gsk_t1") {
          return new Response("limit", { status: 429 });
        }
        return Response.json({ text: "hello world" });
      },
    },
  );
  assert.deepEqual(sttAuth, ["Bearer gsk_t1", "Bearer gsk_t2"]);
  assert.equal(transcript, "hello world");

  clearPools();
  const chatAuth = [];
  const chatAnswers = [];
  const groqBot = new Groq(
    "gsk_c1, gsk_c2",
    {
      model: defaults.groq,
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      act: assert.fail,
      error: assert.fail,
      done: (text) => chatAnswers.push(text),
    },
    async (_url, init) => {
      chatAuth.push(init.headers.Authorization);
      if (init.headers.Authorization === "Bearer gsk_c1") {
        return new Response("limit", { status: 429 });
      }
      return Response.json({
        choices: [{ message: { content: "Groq rotated" } }],
      });
    },
  );
  await groqBot.ask("hi");
  assert.deepEqual(chatAuth, ["Bearer gsk_c1", "Bearer gsk_c2"]);
  assert.deepEqual(chatAnswers, ["Groq rotated"]);
});

test("Gemini Live rotates on handshake 429, keeps single key in URL, and exposes Groq fallback message when exhausted", async (t) => {
  clearPools();
  class MockSocket extends EventEmitter {
    readyState = 0;
    sent = [];
    constructor(url) {
      super();
      this.url = url;
    }
    open() {
      this.readyState = 1;
      this.emit("open");
    }
    send(json) {
      this.sent.push(JSON.parse(json));
    }
    message(event) {
      this.emit("message", Buffer.from(JSON.stringify(event)));
    }
    close() {
      this.readyState = 3;
      this.emit("close", 1000);
    }
  }

  assert.throws(
    () =>
      new Gemini("sk-bad, AIzaGood", {
        provider: "gemini",
        model: defaults.gemini,
        preferences: "",
      }),
    /Add a Google Gemini API key/,
  );

  const bot = new Gemini(
    "AIzaLive1\nAIzaLive2",
    {
      provider: "gemini",
      model: defaults.gemini,
      groqKey: "gsk_live_fallback",
      preferences: "",
      frame: async () => "data:image/jpeg;base64,AA==",
      arm() {},
      cancel() {},
      status() {},
      done() {},
      error() {},
      act: async () => "Executed",
    },
    MockSocket,
  );
  t.after(() => bot.close());

  // Websocket URL uses only ONE key, never the list
  const ready = bot.voiceReady();
  const ws1 = bot.ws;
  assert.equal(new URL(ws1.url).searchParams.get("key"), "AIzaLive1");
  assert(!ws1.url.includes("AIzaLive2"));

  // Handshake 429 rotates cleanly to AIzaLive2 without surfacing an error
  ws1.emit("unexpected-response", null, { statusCode: 429, resume() {} });
  await flush();
  const ws2 = bot.ws;
  assert.notEqual(ws2, ws1);
  assert.equal(new URL(ws2.url).searchParams.get("key"), "AIzaLive2");
  ws2.open();
  ws2.message({ setupComplete: {} });
  await ready;

  // Open-session rate limit marks active key for the next connection without replaying
  clearPools();
  const openErrors = [];
  const openBot = new Gemini(
    "AIzaOpen1, AIzaOpen2",
    {
      provider: "gemini",
      model: defaults.gemini,
      preferences: "",
      frame: async () => "data:image/jpeg;base64,AA==",
      arm() {},
      cancel() {},
      status() {},
      done() {},
      error: (msg) => openErrors.push(msg),
      act: async () => "Executed",
    },
    MockSocket,
  );
  t.after(() => openBot.close());
  const openReady = openBot.voiceReady();
  openBot.ws.open();
  openBot.ws.message({ setupComplete: {} });
  await openReady;
  openBot.ws.message({ error: { code: 429, status: "RESOURCE_EXHAUSTED" } });
  assert.deepEqual(openErrors, [
    "Gemini Live rate limit reached. Try again shortly.",
  ]);
  const nextBot = new Gemini(
    "AIzaOpen1, AIzaOpen2",
    {
      provider: "gemini",
      model: defaults.gemini,
      preferences: "",
      frame: async () => "data:image/jpeg;base64,AA==",
      arm() {},
      cancel() {},
      status() {},
      done() {},
      error() {},
      act: async () => "Executed",
    },
    MockSocket,
  );
  t.after(() => nextBot.close());
  const nextReady = nextBot.voiceReady();
  assert.equal(new URL(nextBot.ws.url).searchParams.get("key"), "AIzaOpen2");
  nextBot.ws.open();
  nextBot.ws.message({ setupComplete: {} });
  await nextReady;

  // All Gemini keys exhausted -> clear fallback message without raw keys
  clearPools();
  const exhaustedBot = new Gemini(
    "AIzaOnlyOne",
    {
      provider: "gemini",
      model: defaults.gemini,
      groqKey: "gsk_secret_fallback_key",
      preferences: "",
      frame: async () => "data:image/jpeg;base64,AA==",
      arm() {},
      cancel() {},
      status() {},
      done() {},
      error() {},
      act: async () => "Executed",
    },
    MockSocket,
  );
  t.after(() => exhaustedBot.close());
  const failedReady = exhaustedBot.voiceReady();
  exhaustedBot.ws.emit("unexpected-response", null, {
    statusCode: 429,
    resume() {},
  });
  await assert.rejects(
    failedReady,
    (err) =>
      /Gemini keys are rate limited/i.test(err.message) &&
      /Groq/i.test(err.message) &&
      !err.message.includes("AIzaOnlyOne") &&
      !err.message.includes("gsk_secret_fallback_key"),
  );

  const info = geminiExhaustedFallback({
    groqFallback: true,
    groqKey: "gsk_secret_fallback_key",
  });
  assert.equal(info.available, true);
  assert.equal(info.provider, "groq");
  assert(!info.message.includes("gsk_secret_fallback_key"));
});

test("/v1/health never includes API keys", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-health-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenPath = path.join(dir, "bridge-token");
  const bridge = createBridge({
    port: 0,
    tokenPath,
    getHealth: () => ({
      version: "0.9.19",
      provider: "google",
      busy: false,
      paused: false,
      killed: false,
      speed: "",
    }),
  });
  const info = await bridge.listen();
  t.after(() => bridge.close());
  const res = await fetch(`http://127.0.0.1:${info.port}/v1/health`, {
    headers: { Authorization: `Bearer ${info.token}` },
  });
  const text = await res.text();
  assert.equal(res.status, 200);
  assert(!/AIza|gsk_|sk-/.test(text));
});
