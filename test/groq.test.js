const test = require("node:test");
const assert = require("node:assert/strict");
const {
  Groq,
  groqModels,
  transcribeWithGroq,
  createVoiceTranscriber,
} = require("../app/groq");
const { Vercel } = require("../app/vercel");
const { checkKey } = require("../app/connections");
const { recognize, services, browsable } = require("../app/ai");
const {
  availableKey,
  saveConfig,
  readKey,
  credentials,
  defaults,
} = require("../app/providers");

const base = "https://api.groq.com/openai/v1";
const json = (data) => Response.json(data);
const reply = (message) => json({ choices: [{ message }] });
const storage = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from(s),
  decryptString: (b) => b.toString(),
};

test("Groq exposes expected class metadata and default model", () => {
  assert.equal(Groq.stream, true);
  assert.equal(Groq.label, "Groq");
  assert.equal(Groq.endpoint, base + "/chat/completions");
  assert.equal(Groq.transcriptionEndpoint, base + "/audio/transcriptions");
  assert.equal(Groq.whisperModel, "whisper-large-v3-turbo");
  assert.equal(defaults.groq, "meta-llama/llama-4-scout-17b-16e-instruct");
});

test("groqModels fetches with Bearer auth and keeps vision-capable models", async () => {
  const list = await groqModels("gsk_test_1234567890", async (url, init) => {
    assert.equal(url, base + "/models");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, "Bearer gsk_test_1234567890");
    return json({
      data: [
        null,
        { id: "whisper-large-v3-turbo", active: true },
        { id: "llama-3.3-70b-versatile", active: true },
        { id: "meta-llama/llama-guard-4-12b", active: true },
        {
          id: "meta-llama/llama-4-scout-17b-16e-instruct",
          active: true,
        },
        {
          id: "meta-llama/llama-4-maverick-17b-128e-instruct",
          active: true,
        },
        {
          id: "custom/vision-model",
          input_modalities: ["text", "image"],
          active: true,
        },
        {
          id: "inactive/llama-4-scout-17b-16e-instruct",
          active: false,
        },
      ],
    });
  });

  assert.deepEqual(list, [
    { id: "custom/vision-model" },
    { id: "meta-llama/llama-4-maverick-17b-128e-instruct" },
    { id: "meta-llama/llama-4-scout-17b-16e-instruct" },
  ]);

  assert.deepEqual(
    await groqModels("", () => assert.fail("no request without a key")),
    [],
  );

  await assert.rejects(
    groqModels("gsk_bad", async () => ({ ok: false, status: 401 })),
    /Groq model list unavailable/,
  );
});

test("transcribeWithGroq posts multipart audio using whisper-large-v3-turbo", async () => {
  const transcript = await transcribeWithGroq(
    "data:audio/wav;base64,UklGRg==",
    "gsk_test_1234567890",
    {
      language: "en",
      request: async (url, init) => {
        assert.equal(url, base + "/audio/transcriptions");
        assert.equal(init.method, "POST");
        assert.equal(init.redirect, "error");
        assert.equal(init.headers.Authorization, "Bearer gsk_test_1234567890");
        assert.ok(init.body instanceof FormData);
        assert.equal(init.body.get("model"), "whisper-large-v3-turbo");
        assert.equal(init.body.get("language"), "en");
        assert.equal(init.body.get("response_format"), "json");
        assert.ok(init.body.get("file") instanceof Blob);
        return json({ text: "  Open my calendar  " });
      },
    },
  );
  assert.equal(transcript, "Open my calendar");

  await assert.rejects(
    transcribeWithGroq(Buffer.from("audio"), ""),
    /Check your Groq API key/,
  );

  await assert.rejects(
    transcribeWithGroq(Buffer.from("audio"), "gsk_bad", {
      request: async () => ({ ok: false, status: 401 }),
    }),
    /Check your Groq API key/,
  );
});

test("Groq chat completion request streams using Bearer key and desktop tool", async () => {
  const answers = [];
  const client = new Groq(
    "gsk_test_1234567890",
    {
      model: defaults.groq,
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      act: assert.fail,
      error: assert.fail,
      done: (answer) => answers.push(answer),
    },
    async (url, options) => {
      assert.equal(url, base + "/chat/completions");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, "Bearer gsk_test_1234567890");
      const body = JSON.parse(options.body);
      assert.equal(body.model, "meta-llama/llama-4-scout-17b-16e-instruct");
      assert.equal(body.stream, true);
      assert.equal(body.tools[0].function.name, "desktop");
      assert.equal(body.messages.at(-1).content[1].type, "image_url");
      return reply({ content: "A desktop window" });
    },
  );
  await client.ask("What is on my screen?");
  assert.deepEqual(answers, ["A desktop window"]);
});

test("Groq key recognition, config persistence, env fallback, and checkKey wiring", async () => {
  assert.equal(recognize("gsk_0123456789abcdef").service, "Groq");
  assert.ok(browsable.includes("groq"));
  const group = services.find((s) => s.name === "Groq");
  assert.ok(group);
  assert.equal(group.keyPage, "groq");
  assert.deepEqual(
    group.models.map((m) => m.id),
    [
      "meta-llama/llama-4-scout-17b-16e-instruct",
      "meta-llama/llama-4-maverick-17b-128e-instruct",
    ],
  );

  const prefs = {
    provider: "groq",
    key: "gsk_0123456789abcdef",
    preferences: "",
    model: defaults.groq,
  };
  const saved = saveConfig({}, prefs, storage, {});
  assert.equal(readKey("groq", saved, storage, {}), prefs.key);

  const env = { GROQ_API_KEY: "gsk_from_env" };
  assert.equal(availableKey({}, env), "groq");
  assert.equal(readKey("groq", {}, storage, env), "gsk_from_env");
  assert.deepEqual(credentials({}, env).groq, {
    saved: false,
    env: "GROQ_API_KEY",
  });

  assert.throws(
    () =>
      saveConfig(
        {},
        { ...prefs, provider: "openai", model: defaults.openai },
        storage,
        {},
      ),
    /Choose Groq for this key/,
  );

  await checkKey("groq", defaults.groq, "gsk_test", async (url, init) => {
    assert.equal(url, base + "/models");
    assert.equal(init.headers.Authorization, "Bearer gsk_test");
    return new Response("{}", { status: 200 });
  });
});

test("createVoiceTranscriber routes through Groq and falls back to local Whisper", async () => {
  const calls = [];
  const transcriber = createVoiceTranscriber({
    groqKey: "gsk_voice_123",
    groqVoice: true,
    language: "en",
    localTranscribe: async () => {
      calls.push("local");
      return "from local whisper";
    },
    request: async (url, init) => {
      calls.push("groq");
      assert.equal(url, base + "/audio/transcriptions");
      assert.equal(init.body.get("model"), "whisper-large-v3-turbo");
      return json({ text: "  scroll down  " });
    },
  });
  assert.equal(await transcriber(Buffer.from("audio")), "scroll down");
  assert.deepEqual(calls, ["groq"]);

  // Falls back automatically on Groq rate limit / network error
  calls.length = 0;
  const fallbackOnError = createVoiceTranscriber({
    groqKey: "gsk_voice_123",
    localTranscribe: async () => {
      calls.push("local");
      return "local fallback result";
    },
    request: async () => {
      calls.push("groq");
      return { ok: false, status: 429 };
    },
  });
  assert.equal(
    await fallbackOnError(Buffer.from("audio")),
    "local fallback result",
  );
  assert.deepEqual(calls, ["groq", "local"]);

  // Falls back immediately when groqKey is missing or groqVoice is false
  calls.length = 0;
  const disabled = createVoiceTranscriber({
    groqKey: "gsk_voice_123",
    groqVoice: false,
    localTranscribe: async () => {
      calls.push("local");
      return "local only";
    },
    request: () => assert.fail("Groq must not be called when groqVoice=false"),
  });
  assert.equal(await disabled(Buffer.from("audio")), "local only");
  assert.deepEqual(calls, ["local"]);

  const noKey = createVoiceTranscriber({
    groqKey: "",
    localTranscribe: async () => "local no key",
  });
  assert.equal(await noKey(Buffer.from("audio")), "local no key");

  // Respects AbortSignal cancellation instead of falling back
  const aborted = new AbortController();
  aborted.abort();
  const aborting = createVoiceTranscriber({
    groqKey: "gsk_voice_123",
    localTranscribe: () => assert.fail("Should not fall back on abort"),
    request: async (_url, init) => {
      const err = Error("Aborted");
      err.name = "AbortError";
      assert.equal(init.signal.aborted, true);
      throw err;
    },
  });
  await assert.rejects(
    aborting(Buffer.from("audio"), aborted.signal),
    /Aborted/,
  );
});

test("Groq.voiceReady and WhisperGateway resolve immediately with a Groq key and fall back without one", async () => {
  const groqWithKey = new Groq(
    "gsk_live_key",
    {
      model: defaults.groq,
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      act: assert.fail,
      error: assert.fail,
      done: assert.fail,
    },
    () => assert.fail("voiceReady must not probe local whisper-server"),
  );
  await groqWithKey.voiceReady();

  let whisperProbed = false;
  const groqDisabled = new Groq(
    "gsk_live_key",
    {
      model: defaults.groq,
      groqVoice: false,
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      act: assert.fail,
      error: assert.fail,
      done: assert.fail,
    },
    async (url) => {
      if (url.endsWith("/health")) {
        whisperProbed = true;
        return json({ status: "ok" });
      }
      throw Error("Unexpected URL: " + url);
    },
  );
  await groqDisabled.voiceReady();
  assert.equal(whisperProbed, true);

  // WhisperGateway (e.g. Vercel) also starts voice immediately when groqKey is set
  const vercelWithGroqVoice = new Vercel(
    "vck_test_key",
    {
      model: defaults.vercel,
      groqKey: "gsk_voice_key",
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      act: assert.fail,
      error: assert.fail,
      done: assert.fail,
    },
    () => assert.fail("voiceReady must not probe local whisper-server"),
  );
  await vercelWithGroqVoice.voiceReady();
});
