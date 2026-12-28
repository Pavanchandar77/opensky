const DEFAULT_SAMPLES = 768;

const DEFAULT_TIMING = Object.freeze({
  pictureLag: 120,
  postActionMs: 55,
  pointerRestMs: 15,
  pointerAfterMs: 30,
  wheelRestMs: 100,
  jpegQuality: 78,
  maxDimension: 1440,
});

const TURBO_TIMING = Object.freeze({
  pictureLag: 45,
  postActionMs: 18,
  pointerRestMs: 5,
  pointerAfterMs: 10,
  wheelRestMs: 45,
  jpegQuality: 68,
  maxDimension: 1024,
});

function toView(input) {
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    return { length: input.length, at: (i) => input[i] };
  }
  if (typeof input === "string") {
    return { length: input.length, at: (i) => input.charCodeAt(i) };
  }
  throw Error("Invalid frame input.");
}

/**
 * Compute a deterministic O(1) FNV-1a sampled hash over a frame buffer or string.
 */
function sampleHash(input) {
  const view = toView(input);
  const len = view.length;
  let hash = 0x811c9dc5;
  hash ^= len & 0xff;
  hash = Math.imul(hash, 0x01000193);
  hash ^= (len >>> 8) & 0xff;
  hash = Math.imul(hash, 0x01000193);
  hash ^= (len >>> 16) & 0xff;
  hash = Math.imul(hash, 0x01000193);
  hash ^= (len >>> 24) & 0xff;
  hash = Math.imul(hash, 0x01000193);

  if (len > 0) {
    const samples = Math.min(DEFAULT_SAMPLES, len);
    const step = len / samples;
    for (let i = 0; i < samples; i++) {
      const idx = Math.floor(i * step);
      hash ^= view.at(idx) & 0xff;
      hash = Math.imul(hash, 0x01000193);
    }
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Compute a fast sampled difference ratio in [0, 1] between two frames.
 */
function diffRatio(a, b, sampleCount = 512) {
  if (a === b) return 0;
  const viewA = toView(a);
  const viewB = toView(b);
  const lenA = viewA.length;
  const lenB = viewB.length;
  if (lenA === 0 && lenB === 0) return 0;
  if (lenA !== lenB) return 1;
  const count = Math.max(1, Math.min(sampleCount, lenA));
  const step = lenA / count;
  let diffs = 0;
  for (let i = 0; i < count; i++) {
    const idx = Math.floor(i * step);
    if (viewA.at(idx) !== viewB.at(idx)) diffs++;
  }
  return diffs / count;
}

function framesEqual(a, b) {
  if (a === b) return true;
  if (typeof a === "string" || typeof b === "string") {
    return typeof a === "string" && typeof b === "string" && a === b;
  }
  if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) {
    return a.equals(b);
  }
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.byteLength !== b.byteLength) return false;
    return Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(
      Buffer.from(b.buffer, b.byteOffset, b.byteLength),
    );
  }
  return false;
}

/**
 * Create a frame cache that skips a frame only when it is byte-identical
 * (or string-equal) to the cached frame and younger than maxAgeMs.
 */
function createFrameCache({ maxAgeMs = 4000 } = {}) {
  let lastFrame = null;
  let lastAt = -Infinity;

  function check(frame, now = Date.now()) {
    if (frame == null || frame === "" || frame.length === 0) {
      return { changed: true, ratio: 1, hash: "", skipped: false };
    }
    const hash = sampleHash(frame);
    if (lastFrame === null) {
      lastFrame = frame;
      lastAt = now;
      return { changed: true, ratio: 1, hash, skipped: false };
    }
    const identical = framesEqual(lastFrame, frame);
    const ratio = identical ? 0 : diffRatio(lastFrame, frame);
    const fresh = maxAgeMs > 0 && now >= lastAt && now - lastAt < maxAgeMs;
    if (identical && fresh) {
      return { changed: false, ratio: 0, hash, skipped: true };
    }
    lastFrame = frame;
    lastAt = now;
    return { changed: true, ratio, hash, skipped: false };
  }

  function reset() {
    lastFrame = null;
    lastAt = -Infinity;
  }

  return { check, reset };
}

/**
 * Return adaptive post-action timings and encoding parameters for speed mode.
 */
function settleTiming(speed, _platform = process.platform) {
  const fast = speed === "turbo" || speed === "ultrafast" || speed === "fast";
  return { ...(fast ? TURBO_TIMING : DEFAULT_TIMING) };
}

/**
 * Downscale and JPEG-encode an Electron nativeImage (or mock image) using
 * settleTiming defaults or explicit overrides.
 */
function encodeFastFrame(image, options = {}) {
  if (
    !image ||
    typeof image.getSize !== "function" ||
    typeof image.toJPEG !== "function"
  ) {
    throw Error("Invalid image.");
  }
  const timing = settleTiming(options.speed);
  const quality = options.quality ?? timing.jpegQuality;
  const maxDimension = options.maxDimension ?? timing.maxDimension;
  const { width, height } = image.getSize();
  let target = image;
  if (
    maxDimension > 0 &&
    Math.max(width, height) > maxDimension &&
    typeof image.resize === "function"
  ) {
    target = image.resize(
      width >= height ? { width: maxDimension } : { height: maxDimension },
    );
  }
  const bytes = target.toJPEG(quality);
  const b64 = Buffer.isBuffer(bytes)
    ? bytes.toString("base64")
    : Buffer.from(bytes).toString("base64");
  return "data:image/jpeg;base64," + b64;
}

module.exports = {
  sampleHash,
  diffRatio,
  createFrameCache,
  settleTiming,
  encodeFastFrame,
};
