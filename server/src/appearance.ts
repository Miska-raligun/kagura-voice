import { validateRig, type Rig } from "./visual/rig.ts";
import { modes, type Mode } from "./visual/driver.ts";
// 两端共享的皮肤格式。导入只取白名单字段，不把 JSON 拼成样式或 URL。
import catalog from "../../docs/design/kagura-desktop/themes.json" with { type: "json" };
export const presets = catalog.presets;
export const layers = ["avatar", "portrait", "scene", "idle", "listen", "think", "speak"] as const;
export type Layer = (typeof layers)[number];
export const colors = ["bg", "ink", "action", "accent", "bubble"] as const;
export type Skin = Record<Layer | (typeof colors)[number], string> & {
  name: string;
  description: string;
  motion?: Mode;
  closed?: string;
  rig?: Rig;
  model?: string;
  mapping?: Record<string, string>;
};
export const artwork = ["Kagura.png", ...presets.flatMap((p) => [p.portrait, p.quiet || ""]).filter(Boolean)];
export const localId = (v: string) => /^[a-f0-9]{64}$/.test(v);
export function preset(index = 0, quiet = false): Skin {
  const p = presets[index] ?? presets[0];
  const portrait = (quiet && p.quiet) || p.portrait;
  return {
    name: quiet ? "暮色 · 静谧" : p.name,
    description: p.description,
    bg: p.bg,
    ink: p.ink,
    action: p.action,
    accent: p.accent,
    bubble: p.bubble,
    portrait,
    avatar: index ? portrait : artwork[0],
    scene: "",
    idle: "",
    listen: "",
    think: "",
    speak: "",
  };
}
export function baseSkin(id: string): Skin {
  const skin = preset();
  return id === "main" ? skin : { ...skin, name: "默认", description: "", portrait: "", avatar: "" };
}
export function contrast(a: string, b: string) {
  const lum = (hex: string) =>
    [1, 3, 5].reduce((s, i, j) => {
      const n = parseInt(hex.slice(i, i + 2), 16) / 255;
      return s + [0.2126, 0.7152, 0.0722][j] * (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4);
    }, 0);
  const x = lum(a),
    y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
export function validateSkin(input: unknown): Skin {
  const s = input as Skin;
  if (
    !s ||
    typeof s.name !== "string" ||
    !s.name.trim() ||
    s.name.length > 48 ||
    typeof s.description !== "string" ||
    s.description.length > 1200
  )
    throw Error("请检查皮肤名称或描述");
  const out = preset();
  out.name = s.name.trim();
  out.description = s.description;
  for (const c of colors) {
    if (typeof s[c] !== "string" || !/^#[\da-f]{6}$/i.test(s[c])) throw Error("颜色格式不正确");
    out[c] = s[c];
  }
  for (const l of layers) {
    const v = s[l] ?? "";
    if (typeof v !== "string" || (v && !artwork.includes(v) && !localId(v))) throw Error("仅允许本地图片");
    out[l] = v;
  }
  if (
    Math.min(
      contrast(out.bg, out.ink),
      contrast(out.bubble, out.ink),
      contrast("#ffffff", out.ink),
      contrast(out.bg, out.action),
      contrast("#ffffff", out.action),
    ) < 4.5
  )
    throw Error("文字对比度不足 4.5，请调深文字或按钮颜色");
  if (s.motion !== undefined) {
    if (!modes.includes(s.motion)) throw Error("未知渲染方式");
    out.motion = s.motion;
  }
  if (s.closed) {
    if (typeof s.closed !== "string" || (!localId(s.closed) && !artwork.includes(s.closed))) throw Error("闭眼帧无效");
    out.closed = s.closed;
  }
  if (s.model) {
    if (typeof s.model !== "string" || !localId(s.model)) throw Error("模型编号无效");
    out.model = s.model;
    const pairs = Object.entries(s.mapping || {});
    if (
      pairs.length > 40 ||
      pairs.some(([k, v]) => !/^(motion|expression|param)\.[a-zA-Z]+$/.test(k) || typeof v !== "string" || v.length > 120)
    )
      throw Error("模型映射无效");
    out.mapping = Object.fromEntries(pairs);
  }
  if (s.rig) out.rig = validateRig(s.rig);
  return out;
}
