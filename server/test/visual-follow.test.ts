import { expect, it } from "vitest";
import { Follow } from "../src/visual/follow.ts";
import { saveSkin } from "../src/skins.ts";
import { preset } from "../src/appearance.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { encode } from "jpeg-js";
it("persists A B A across reconnect, scopes notifications, validates role and ignores stale ACK", () => {
  const dir = mkdtempSync(tmpdir() + "/follow-"),
    notes: string[] = [];
  const idle = encode({ width: 320, height: 240, data: Buffer.alloc(307200) }).data.toString("base64");
  for (const a of ["a", "b"]) saveSkin(dir + "/" + a, { base: 0, skin: preset(), frames: { idle } });
  let role = "x";
  const ctx: any = {
    cfg: { dataDir: dir },
    roles: { get: () => ({ id: role }), find: (id: string) => ({ agent: id }), set: (_: string, id: string) => (role = id) },
    mqtt: { ok: true, publish: (topic: string) => notes.push(topic) },
    hb: { devices: new Map([["d", { data: { visual: 1 } }]]) },
  };
  const f = new Follow(ctx, (a) => dir + "/" + a);
  const owner = "window-012345678";
  const a = f.configure("d", { owner, mode: "visual", agent: "a" });
  expect(() => f.configure("d", { owner: owner + "2", mode: "visual", agent: "a" })).toThrow();
  ctx.mqtt.ok = false;
  f.choose("d", owner, "b");
  const b = f.choose("d", owner, "a");
  expect(new Follow(ctx, () => dir).get("d").selectionSeq).toBe(3);
  expect(notes).toEqual(["kagura/cmd/d"]);
  expect(() => f.ack("d", { ...a, state: "active" })).toThrow();
  expect(() => f.target("d", "../")).toThrow();
  f.ack("d", { ...b, state: "verified" });
  f.ack("d", { ...b, state: "active" });
  f.ack("d", { ...b, state: "active" });
  expect(role).toBe("x");
  const full = f.configure("d", { owner, mode: "full", agent: "b", role: "b", confirmed: true });
  expect(role).toBe("x");
  f.ack("d", { ...full, state: "verified" });
  expect(role).toBe("b");
  f.ack("d", { ...full, state: "failed" });
  expect(role).toBe("x");
  f.pause("d");
  expect(() => f.choose("d", owner, "a")).toThrow();
});
