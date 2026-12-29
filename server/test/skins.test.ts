import { afterEach, describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { artwork, baseSkin, contrast, preset, validateSkin } from "../src/appearance.ts";
import { generate, imageService, readSkins, saveSkin } from "../src/skins.ts";

const tmp: string[] = [];
function dir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "kg-look-"));
  tmp.push(d);
  return d;
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("角色工坊", () => {
  it("默认、活泼、安静和月下主题的素材存在且文字对比度合格", () => {
    for (const s of [baseSkin("new"), baseSkin("main"), preset(0, true), preset(1)]) {
      expect(validateSkin(s)).toEqual(s);
      expect(contrast(s.action, s.bg)).toBeGreaterThanOrEqual(4.5);
    }
    for (const id of artwork) expect(fs.existsSync(path.resolve("../docs/design/kagura-desktop", id))).toBe(true);
    expect(baseSkin("凛").portrait).toBe("");
  });
  it("不接收外部资源、路径、CSS、低对比度和多余字段", () => {
    for (const patch of [
      { avatar: "https://example.org/a" },
      { scene: "../a" },
      { bg: "url(x)" },
      { ink: "#faf7ef" },
      { portrait: "__proto__" },
    ])
      expect(() => validateSkin({ ...preset(), ...patch })).toThrow();
    expect(validateSkin({ ...preset(), script: "bad" })).toEqual(preset());
  });
  it("皮肤按角色独立保存，重读、回退、并发与缺图", () => {
    const a = dir(),
      b = dir();
    expect(readSkins(a)).toEqual([]);
    saveSkin(a, { base: 0, skin: preset() });
    saveSkin(b, { base: 0, skin: preset(1) });
    saveSkin(a, { base: 1, skin: preset(0, true) });
    expect(() => saveSkin(a, { base: 1, skin: preset(1) })).toThrow(/更新/);
    expect(() => saveSkin(a, { base: 2, skin: { ...preset(), scene: "a".repeat(64) } })).toThrow(/图片/);
    expect(readSkins(a)[0].skin).toEqual(preset(0, true));
    saveSkin(a, { base: 2, skin: readSkins(a)[1].skin });
    expect(readSkins(a)[0]).toEqual({ version: 3, skin: preset() });
    expect(readSkins(b)[0].skin).toEqual(preset(1));
  });
  it("内容摘要匹配后才能写入本地图片", () => {
    const a = dir(),
      jpg = Buffer.from([255, 216, 255, 217]);
    const id = createHash("sha256").update(jpg).digest("hex");
    const skin = { ...preset(), portrait: id };
    expect(() => saveSkin(a, { base: 0, skin, assets: { [id]: "invalid" } })).toThrow();
    saveSkin(a, { base: 0, skin, assets: { [id]: jpg.toString("base64") } });
    expect(saveSkin(a, { base: 1, skin })[0].skin.portrait).toEqual(id);
  });
  it("未确认、费用改变不请求，生成只发描述及模型参数", async () => {
    vi.stubEnv("KAGURA_IMAGE_BASE", "https://example.org/v1");
    vi.stubEnv("KAGURA_IMAGE_MODEL", "test");
    vi.stubEnv("KAGURA_IMAGE_PRICE", "1");
    vi.stubEnv("KAGURA_IMAGE_KEY", "hidden");
    const request = vi.fn(async (_url: string, _opts: RequestInit) => Response.json({ data: [{ b64_json: "ok" }] }));
    vi.stubGlobal("fetch", request);
    const data = { ...imageService()!, prompt: "山间", confirmed: true, conversation: "私聊" };
    expect(JSON.stringify(data)).not.toContain("hidden");
    await expect(generate({ ...data, confirmed: false })).rejects.toThrow();
    await expect(generate({ ...data, price: "0" })).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    await generate(data);
    expect(JSON.parse(String(request.mock.calls[0][1].body))).toEqual({ prompt: "山间", model: "test", size: "1024x1536" });
  });
});
