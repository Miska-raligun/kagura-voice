import { expect, it } from "vitest";
import { Director, sample } from "../src/visual/driver.ts";
import { validateSkin, preset } from "../src/appearance.ts";
it("no implicit animation; foreign sessions, duplicates and old completions ignored", () => {
  expect(validateSkin(preset()).motion).toBeUndefined();
  const d = new Director("a", "s");
  const e = { agentId: "a", sessionKey: "s", source: "local", runId: "2", seq: 2, type: "think" } as const;
  d.push(e, 0);
  d.push({ ...e, sessionKey: "b", type: "speak", seq: 3 }, 1);
  d.push({ ...e, runId: "1", type: "end", seq: 4 }, 2);
  expect(d.at(140)).toBe("idle");
  expect(d.at(160)).toBe("think");
  d.push({ ...e, type: "end", seq: 5 }, 170);
  d.push(e, 180);
  expect(d.at(300)).toBe("idle");
  expect(sample(300, "speak", 42).mouthOpen).toBe(0);
  expect(sample(300, "speak", 42)).toEqual(sample(300, "speak", 42));
});
import { detect, Spring, validateRig, deform, type Rig } from "../src/visual/rig.ts";
import { Envelope } from "../src/visual/driver.ts";
it("rejects occlusion and invalid pivots; stable springs, fixed root and silent envelope", () => {
  expect(() => detect(new Uint8Array(320 * 480 * 4))).toThrow();
  const r: Rig = {
    version: 1,
    left: [0.4, 0.3],
    right: [0.6, 0.3],
    mouth: [0.5, 0.4],
    neck: [0.5, 0.5],
    crop: [0.5, 0.3, 1],
    disabled: [],
    width: 0.4,
    turn: 1,
    confidence: 1,
  };
  expect(() => validateRig({ ...r, right: r.left })).toThrow();
  const p = sample(0, "idle");
  expect(deform(r, { ...p, hairSwing: 1 }, 0.3, 0.2)).toEqual(deform(r, p, 0.3, 0.2));
  const s = new Spring();
  for (let i = 0; i < 600; i++) expect(Math.abs(s.advance(i * 17, i % 2 ? 1 : -1))).toBeLessThanOrEqual(1);
  expect(s.advance(30000, 0)).toBe(0);
  const env = new Envelope();
  expect(env.update(0.4, 50)).toBeGreaterThan(0.5);
  env.reset();
  expect(env.update(0.001, 55)).toBe(0);
});
