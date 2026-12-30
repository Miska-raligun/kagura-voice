import { expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "./helpers.ts";
import { animatedPreset, baseSkin, bundledCharacter, characters, preset, validateSkin } from "../src/appearance.ts";
import { readSkins, saveSkin } from "../src/skins.ts";
import { defaultTarget } from "../src/visual/bundled.ts";
import { sha } from "../src/visual/core.ts";
import library from "../src/visual/preset-frames.json" with { type: "json" };

it("默认神乐能直接同步，不写入用户外观历史，普通 Agent 和旧皮肤不变", () => {
  const dir = tmpdir("bundled-default");
  expect(bundledCharacter(baseSkin("main"))).toBe("kagura");
  expect(defaultTarget(dir, "rin")).toBeUndefined();
  const target = defaultTarget(dir, "main");
  expect(target?.core.manifestHash).toHaveLength(64);
  expect(readSkins(dir)).toEqual([]);
  const saved = saveSkin(dir, { base: 0, skin: animatedPreset("kagura") });
  expect(saved[0].core).toEqual(target?.core);
  expect(validateSkin(preset()).rig).toBeUndefined();
});

it.each(characters)("%s 预设绑定、母版摘要、设备帧和缓存一致", id => {
  const dir = tmpdir("bundled-" + id);
  const skin = animatedPreset(id);
  expect(library[id].source).toBe(sha(fs.readFileSync(path.join("../docs/design/kagura-desktop", skin.portrait))));
  expect(library[id].rig).toEqual(skin.rig);
  const [first] = saveSkin(dir, { base: 0, skin });
  expect(first.core).toBeDefined();
  const read = (file: string) => fs.readFileSync(path.join(dir, "portraits", file));
  const body = read(first.core!.manifestHash + ".json");
  expect(sha(body)).toBe(first.core!.manifestHash);
  const { files } = JSON.parse(body.toString());
  expect(Object.keys(files)).toHaveLength(11);
  expect(new Set(["idle", "blink", "half", "open"].map(k => files[k][0])).size).toBe(4);
  for (const k of Object.keys(files)) {
    const [hash, size] = files[k];
    expect(sha(read(hash))).toBe(hash);
    expect(read(hash).length).toBe(size);
  }
  const [theme] = saveSkin(dir, { base: 1, skin: { ...skin, accent: "#aabbcc" } });
  expect(theme.core).toEqual(first.core);
  const [changed] = saveSkin(dir, { base: 2, skin: { ...skin, rig: { ...skin.rig!, turn: 0.2 } } });
  expect(changed.core).toBeUndefined();
  expect(bundledCharacter({ ...skin, portrait: preset().portrait })).toBeUndefined();
});
