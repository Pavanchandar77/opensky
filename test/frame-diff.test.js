const test = require("node:test");
const assert = require("node:assert/strict");
const {
  sampleHash,
  diffRatio,
  createFrameCache,
  settleTiming,
  encodeFastFrame,
} = require("../app/frame-diff");
const { setOption } = require("../app/options");
const { saveConfig, defaults } = require("../app/providers");

test("sampleHash is deterministic across Buffer, Uint8Array, and strings and stays O(1)", () => {
  const buf = Buffer.alloc(2 * 1024 * 1024, 0x41);
  const u8 = new Uint8Array(buf);
  const hash1 = sampleHash(buf);
  const hash2 = sampleHash(u8);
  assert.equal(hash1, hash2);
  assert.match(hash1, /^[0-9a-f]{8}$/);

  const modified = Buffer.from(buf);
  modified[Math.floor(modified.length / 2)] = 0x42;
  assert.notEqual(sampleHash(modified), hash1);

  const strA = "data:image/jpeg;base64," + "A".repeat(4096);
  const strB = "data:image/jpeg;base64," + "B".repeat(4096);
  assert.equal(sampleHash(strA), sampleHash(strA));
  assert.notEqual(sampleHash(strA), sampleHash(strB));

  const start = performance.now();
  for (let i = 0; i < 10; i++) sampleHash(buf);
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 100, `Expected fast O(1) hashing, took ${elapsedMs}ms`);
});

test("diffRatio returns 0 for identical frames, 1 for different sizes/content, and partial ratios", () => {
  const a = Buffer.alloc(1024, 0x10);
  const b = Buffer.alloc(1024, 0x10);
  assert.equal(diffRatio(a, b), 0);

  const completelyDifferent = Buffer.alloc(1024, 0xff);
  assert.equal(diffRatio(a, completelyDifferent), 1);

  const differentSize = Buffer.alloc(2048, 0x10);
  assert.equal(diffRatio(a, differentSize), 1);

  const half = Buffer.from(a);
  for (let i = 0; i < 512; i++) half[i] = 0x20;
  const ratio = diffRatio(a, half, 512);
  assert.ok(ratio > 0.4 && ratio < 0.6, `Expected ~0.5, got ${ratio}`);
});

test("createFrameCache skips only exact duplicates younger than maxAgeMs", () => {
  const cache = createFrameCache({ maxAgeMs: 4000 });
  const frame1 = Buffer.alloc(2048, 1);

  const first = cache.check(frame1, 1000);
  assert.equal(first.changed, true);
  assert.equal(first.skipped, false);

  // Exact Buffer duplicate younger than maxAgeMs is skipped
  const dup = cache.check(Buffer.from(frame1), 2000);
  assert.equal(dup.changed, false);
  assert.equal(dup.ratio, 0);
  assert.equal(dup.skipped, true);

  // Exact expiry boundary (now - lastAt === maxAgeMs) is not skipped
  const atExpiry = cache.check(Buffer.from(frame1), 5000);
  assert.equal(atExpiry.changed, true);
  assert.equal(atExpiry.ratio, 0);
  assert.equal(atExpiry.skipped, false);

  // Exact Uint8Array duplicate younger than maxAgeMs is skipped
  const u8Cache = createFrameCache({ maxAgeMs: 4000 });
  const u8a = new Uint8Array(1024).fill(7);
  assert.equal(u8Cache.check(u8a, 1000).skipped, false);
  assert.equal(u8Cache.check(new Uint8Array(u8a), 2000).skipped, true);

  // Exact string duplicate younger than maxAgeMs is skipped
  const strCache = createFrameCache({ maxAgeMs: 4000 });
  const strFrame = "data:image/jpeg;base64," + "A".repeat(1024);
  assert.equal(strCache.check(strFrame, 1000).skipped, false);
  assert.equal(
    strCache.check("data:image/jpeg;base64," + "A".repeat(1024), 2000).skipped,
    true,
  );

  cache.reset();
  const afterReset = cache.check(Buffer.from(frame1), 5500);
  assert.equal(afterReset.changed, true);
  assert.equal(afterReset.skipped, false);
});

test("createFrameCache does not skip one-byte or small region changes missed by sampling", () => {
  const cache = createFrameCache({ maxAgeMs: 4000 });
  const base = Buffer.alloc(2_000_000, 0x41);
  assert.equal(cache.check(base, 1000).skipped, false);

  // 1-byte change at an unsampled offset (diffRatio === 0, identical sampleHash)
  const oneByte = Buffer.from(base);
  oneByte[1000] = 0x42;
  assert.equal(sampleHash(base), sampleHash(oneByte));
  assert.equal(diffRatio(base, oneByte), 0);
  const oneByteResult = cache.check(oneByte, 1500);
  assert.equal(oneByteResult.changed, true);
  assert.equal(oneByteResult.skipped, false);

  // Small 200-byte changed region whose sampled diffRatio (~0.00195) is below 0.005
  const smallRegion = Buffer.from(oneByte);
  smallRegion.fill(0x43, 0, 200);
  const sampledRatio = diffRatio(oneByte, smallRegion);
  assert.ok(
    sampledRatio > 0 && sampledRatio < 0.005,
    `Expected sampled ratio in (0, 0.005), got ${sampledRatio}`,
  );
  const regionResult = cache.check(smallRegion, 2000);
  assert.equal(regionResult.changed, true);
  assert.equal(regionResult.skipped, false);

  // 1-byte Uint8Array change at an unsampled offset
  const u8Cache = createFrameCache({ maxAgeMs: 4000 });
  const u8Base = new Uint8Array(2_000_000).fill(0x10);
  u8Cache.check(u8Base, 1000);
  const u8OneByte = new Uint8Array(u8Base);
  u8OneByte[1000] = 0x11;
  assert.equal(diffRatio(u8Base, u8OneByte), 0);
  const u8Res = u8Cache.check(u8OneByte, 1500);
  assert.equal(u8Res.changed, true);
  assert.equal(u8Res.skipped, false);

  // 1-char string change at an unsampled offset
  const strCache = createFrameCache({ maxAgeMs: 4000 });
  const strBase = "A".repeat(200_000);
  strCache.check(strBase, 1000);
  const strOneChar = strBase.slice(0, 100) + "B" + strBase.slice(101);
  assert.equal(diffRatio(strBase, strOneChar), 0);
  const strRes = strCache.check(strOneChar, 1500);
  assert.equal(strRes.changed, true);
  assert.equal(strRes.skipped, false);
});

test("settleTiming returns default vs turbo/ultrafast adaptive timings", () => {
  const standard = {
    pictureLag: 120,
    postActionMs: 55,
    pointerRestMs: 15,
    pointerAfterMs: 30,
    wheelRestMs: 100,
    jpegQuality: 78,
    maxDimension: 1440,
  };
  const turbo = {
    pictureLag: 45,
    postActionMs: 18,
    pointerRestMs: 5,
    pointerAfterMs: 10,
    wheelRestMs: 45,
    jpegQuality: 68,
    maxDimension: 1024,
  };

  assert.deepEqual(settleTiming(""), standard);
  assert.deepEqual(settleTiming(undefined), standard);
  assert.deepEqual(settleTiming("priority"), standard);

  assert.deepEqual(settleTiming("turbo"), turbo);
  assert.deepEqual(settleTiming("ultrafast"), turbo);
  assert.deepEqual(settleTiming("fast"), turbo);
});

test("encodeFastFrame downscales large images and applies speed quality", () => {
  const calls = [];
  const makeImage = (width, height) => ({
    getSize: () => ({ width, height }),
    resize(opts) {
      calls.push(["resize", opts]);
      const ratio = opts.width ? opts.width / width : opts.height / height;
      return makeImage(Math.round(width * ratio), Math.round(height * ratio));
    },
    toJPEG(quality) {
      calls.push(["toJPEG", quality, width, height]);
      return Buffer.from(`jpeg-${width}x${height}-q${quality}`);
    },
  });

  const big = makeImage(2560, 1440);
  const outTurbo = encodeFastFrame(big, { speed: "turbo" });
  assert.ok(outTurbo.startsWith("data:image/jpeg;base64,"));
  assert.deepEqual(calls, [
    ["resize", { width: 1024 }],
    ["toJPEG", 68, 1024, 576],
  ]);

  calls.length = 0;
  const outDefault = encodeFastFrame(big, { speed: "" });
  assert.ok(outDefault.startsWith("data:image/jpeg;base64,"));
  assert.deepEqual(calls, [
    ["resize", { width: 1440 }],
    ["toJPEG", 78, 1440, 810],
  ]);

  calls.length = 0;
  const small = makeImage(800, 600);
  encodeFastFrame(small, { speed: "turbo" });
  assert.deepEqual(calls, [["toJPEG", 68, 800, 600]]);
});

test("config.speed accepts turbo in setOption and saveConfig", () => {
  assert.equal(setOption({}, "speed", "turbo").speed, "turbo");
  assert.throws(() => setOption({}, "speed", "warp"));

  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(s),
    decryptString: (b) => b.toString(),
  };
  const saved = saveConfig(
    {},
    {
      provider: "groq",
      model: defaults.groq,
      key: "gsk_test_1234567890",
      preferences: "",
      speed: "turbo",
    },
    storage,
    {},
  );
  assert.equal(saved.speed, "turbo");
});
