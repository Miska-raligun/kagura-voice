import { it, expect } from "vitest";
import { encode } from "jpeg-js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { rgb565, validateRect, compile } from "../src/visual/core.ts";
import { preset } from "../src/appearance.ts";
it("checks primaries, endian, bounds, compact rows and truncation", () => {
  const rgba = Buffer.from("ff0000ff00ff00ff0000ffffffffffff000000ff", "hex");
  const raw = rgb565(rgba);
  expect(raw.toString("hex")).toBe("00f8e0071f00ffff0000");
  expect(rgb565(rgba, true).toString("hex")).toBe("f80007e0001fffff0000");
  const r = { format: "rgb565le", x: 315, y: 239, w: 5, h: 1, offset: 0, length: 10, stride: 10, durationMs: 140 };
  validateRect(r, raw);
  expect(() => validateRect({ ...r, x: 316 }, raw)).toThrow();
  expect(() => validateRect(r, raw.subarray(1))).toThrow();
});
it("decodes the real JPEG and deduplicates poses", () => {
  const dir = mkdtempSync(tmpdir() + "/frame-");
  const img = encode({ width: 320, height: 240, data: Buffer.alloc(320 * 240 * 4) }).data;
  const idle = img.toString("base64");
  expect(compile(dir, preset(), { idle, blink: idle }).bytes).toBe(img.length);
  expect(() => compile(dir, preset(), { idle: idle.slice(0, -12) })).toThrow();
});
import { patches } from "../src/visual/core.ts";
it("uses a common clipped rectangle including the decoded JPEG restoration frame", () => {
  const neutral = Buffer.alloc(320 * 240 * 4, 255),
    smile = Buffer.from(neutral);
  smile[0] = 0;
  const jpeg = encode({ width: 320, height: 240, data: neutral }).data;
  const result = patches(jpeg, [neutral, smile])!;
  expect(result.map((r) => [r.x, r.y, r.w, r.h, r.length])).toEqual([
    [0, 0, 3, 3, 18],
    [0, 0, 3, 3, 18],
  ]);
  expect(result[0].asset).not.toEqual(result[1].asset);
  smile[smile.length - 2] = 0;
  expect(patches(jpeg, [neutral, smile])).toBeNull();
});
