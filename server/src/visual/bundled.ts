// Server only. Do not send the JPEG library to the browser on initial load.
import fs from "node:fs";
import path from "node:path";
import { animatedPreset, baseSkin, bundledCharacter, type Skin } from "../appearance.ts";
import { compile, sha } from "./core.ts";
import library from "./preset-frames.json" with { type: "json" };

export function packagedFrames(id: keyof typeof library) {
  const { slots, frames } = library[id];
  return Object.fromEntries(Object.entries(slots).map(([k, i]) => [k, frames[i]]));
}

export function packagedCore(dir: string, skin: Skin) {
  const id = bundledCharacter(skin);
  if (!id) return;
  fs.mkdirSync(dir, { recursive: true });
  return compile(dir, skin, packagedFrames(id));
}

// An unedited default has no history. Materialize only on explicit device selection.
export function defaultTarget(dir: string, agent: string, preset?: "kagura" | "rin", saved?: Skin) {
  const skin = preset ? animatedPreset(preset) : saved ?? baseSkin(agent);
  const core = packagedCore(path.join(dir, "portraits"), skin);
  if (core) return { core, version: 0, visualId: "builtin-" + sha(skin.portrait).slice(0, 20) };
}
