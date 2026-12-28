const { WhisperGateway } = require("./vercel");
const { complete } = require("./complete");
const { ready, transcribe } = require("./local-services");
const { validModel, hasCapability, defaults } = require("./providers");
const { serviceError } = require("./chat-stream");
const { parseKeyList, getPool, fetchWithKeyPool } = require("./key-pool");

const base = "https://api.groq.com/openai/v1";
const visionModelPattern = /(?:llama-?4-(?:scout|maverick)|vision|llava)/i;
const nonVisionModelPattern =
  /(?:whisper|tts|guard|embed|rerank|orpheus|distil-whisper)/i;

function isUsableGroqVisionModel(model) {
  if (!model || !validModel("groq", model.id)) return false;
  if (model.active === false) return false;
  if (nonVisionModelPattern.test(model.id)) return false;
  const modalities =
    model.input_modalities ?? model.architecture?.input_modalities;
  if (Array.isArray(modalities)) return hasCapability(modalities, "image");
  return visionModelPattern.test(model.id);
}

function groqVisionModel(model) {
  if (
    typeof model === "string" &&
    validModel("groq", model) &&
    !nonVisionModelPattern.test(model) &&
    visionModelPattern.test(model)
  ) {
    return model;
  }
  return defaults.groq;
}

async function groqModels(key, request = fetch) {
  const keys = parseKeyList(key);
  if (!keys.length) return [];
  let response;
  if (keys.length === 1) {
    response = await request(base + "/models", {
      headers: { Authorization: "Bearer " + keys[0] },
      signal: AbortSignal.timeout(8000),
      redirect: "error",
    });
  } else {
    const pool = getPool("groq", keys);
    try {
      ({ response } = await fetchWithKeyPool(
        request,
        base + "/models",
        {
          headers: {},
          signal: AbortSignal.timeout(8000),
          redirect: "error",
        },
        pool,
      ));
    } catch (error) {
      if (error?.exhausted) throw Error("Groq model list unavailable.");
      throw error;
    }
  }
  if (!response.ok) throw Error("Groq model list unavailable.");
  const { data } = await response.json();
  if (!Array.isArray(data)) return [];
  return data
    .filter(isUsableGroqVisionModel)
    .map(({ id }) => ({ id }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function toAudioBlob(audio) {
  if (typeof audio === "string") {
    const match = /^data:([^;,]+)?(?:;[^,]*)?;base64,([\s\S]+)$/.exec(audio);
    if (match) {
      return new Blob([Buffer.from(match[2], "base64")], {
        type: match[1] || "audio/wav",
      });
    }
    return new Blob([Buffer.from(audio, "base64")], { type: "audio/wav" });
  }
  if (audio instanceof Blob) return audio;
  if (Buffer.isBuffer(audio) || audio instanceof Uint8Array)
    return new Blob([audio], { type: "audio/wav" });
  throw Error("Invalid audio input.");
}

async function transcribeWithGroq(
  audio,
  key,
  options = {},
  requestArg = options.request || fetch,
) {
  const keys = parseKeyList(key);
  if (!keys.length) throw Error("Check your Groq API key.");
  const request = typeof options === "function" ? options : requestArg;
  const opts = typeof options === "function" ? {} : options;
  const form = new FormData();
  form.append("file", toAudioBlob(audio), opts.filename || "audio.wav");
  form.append("model", opts.model || Groq.whisperModel);
  if (opts.language && opts.language !== "auto")
    form.append("language", opts.language);
  form.append("response_format", "json");

  let response;
  const signal = opts.signal ?? AbortSignal.timeout(15000);
  if (keys.length === 1) {
    response = await request(Groq.transcriptionEndpoint, {
      method: "POST",
      headers: { Authorization: "Bearer " + keys[0] },
      body: form,
      redirect: "error",
      signal,
    });
  } else {
    const pool = getPool("groq", keys);
    try {
      ({ response } = await fetchWithKeyPool(
        request,
        Groq.transcriptionEndpoint,
        {
          method: "POST",
          headers: {},
          body: form,
          redirect: "error",
          signal,
        },
        pool,
      ));
    } catch (error) {
      if (error?.exhausted)
        throw Error("Groq rate limit reached. Try again shortly.");
      throw error;
    }
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403)
      throw Error("Check your Groq API key.");
    if (response.status === 429)
      throw Error("Groq rate limit reached. Try again shortly.");
    throw Error("Groq transcription failed.");
  }
  const data = await response.json();
  return typeof data?.text === "string" ? data.text.trim() : "";
}

/**
 * Create a voice transcriber that uses Groq whisper-large-v3-turbo when a Groq
 * key is configured and automatically falls back to local Whisper on error or
 * missing key.
 */
function createVoiceTranscriber({
  groqKey,
  groqVoice,
  language,
  localTranscribe,
  request = fetch,
} = {}) {
  const useGroq = parseKeyList(groqKey).length > 0 && groqVoice !== false;
  return async (audio, signal, clip) => {
    if (useGroq) {
      try {
        return await transcribeWithGroq(audio, groqKey, {
          signal,
          language: clip?.language || language,
          request,
        });
      } catch (error) {
        if (signal?.aborted || error?.name === "AbortError") throw error;
        if (typeof localTranscribe === "function") {
          return await localTranscribe(audio, signal, clip);
        }
        throw error;
      }
    }
    if (typeof localTranscribe === "function") {
      return await localTranscribe(audio, signal, clip);
    }
    throw Error("Check your Groq API key.");
  };
}

class Groq extends WhisperGateway {
  static stream = true;
  static label = "Groq";
  static endpoint = base + "/chat/completions";
  static transcriptionEndpoint = base + "/audio/transcriptions";
  static whisperModel = "whisper-large-v3-turbo";

  constructor(key, options, request) {
    super(key, { ...options, groqKey: options?.groqKey ?? key }, request);
    const localTranscribe = (audio, signal, clip) =>
      transcribe(audio, this.request, signal, this.language, this.tr, clip);
    this.speech.useLocalTranscription(
      createVoiceTranscriber({
        groqKey: this.groqKey,
        groqVoice: this.groqVoice,
        language: this.language,
        localTranscribe,
        request: this.request,
      }),
      this.partial && ((text) => this.partial(text)),
      (text) => complete(text, this.shortcuts, this.language),
    );
  }

  async send(url, init) {
    const keys = parseKeyList(this.key);
    if (!keys.length) return super.send(url, init);
    if (keys.length === 1) {
      return super.send(url, {
        ...init,
        headers: { ...init.headers, Authorization: "Bearer " + keys[0] },
      });
    }
    const pool = getPool("groq", keys);
    try {
      const { response, exhausted } = await fetchWithKeyPool(
        this.request,
        url,
        init,
        pool,
      );
      if (exhausted && response?.status !== 429) {
        response?.body?.cancel?.().catch(() => {});
        return new Response(null, { status: 429 });
      }
      return response;
    } catch (error) {
      if (error?.exhausted) return new Response(null, { status: 429 });
      throw error;
    }
  }

  async refused(res, signal, label) {
    if (res.status === 429) return serviceError(label, 429);
    return super.refused(res, signal, label);
  }

  voiceReady() {
    if (parseKeyList(this.groqKey).length > 0 && this.groqVoice !== false)
      return Promise.resolve();
    return ready("whisper", this.request);
  }
}

module.exports = {
  Groq,
  groqModels,
  groqVisionModel,
  transcribeWithGroq,
  createVoiceTranscriber,
};
