import { api } from "../api.ts";
import { bundledCharacter } from "../../src/appearance.ts";
import { useEffect, useState } from "preact/hooks";
import { Btn } from "../ui.tsx";
import { sample, type Reaction, type Activity } from "../../src/visual/driver.ts";
import { validateRig, type Rig } from "../../src/visual/rig.ts";
import { picture, surface, loadPlanes, RigRenderer } from "./rig.ts";
import type { Skin } from "../../src/appearance.ts";

export type Frames = Record<string, string>;
export async function bake(url: string, scene: string, r: Rig, src: (h: string) => string, asset = "") {
  validateRig(r);
  const im = await picture(url),
    bg = scene ? await picture(scene) : null;
  const c = surface(320, 240),
    gl = document.createElement("canvas");
  const [cx, cy, z] = r.crop,
    w = 320 / z,
    h = (w * im.height) / im.width;
  gl.width = Math.round(w);
  gl.height = Math.min(1536, Math.round(h));
  const model = new RigRenderer(gl, im, r, await loadPlanes(r, src), asset);
  const frames: Frames = {};
  try {
    let t = 0;
    function take(key: string, a: Activity = "idle", voice = 0, reaction?: Reaction) {
      const p = sample(0, a, 17, voice, 0, 0, reaction, 550);
      // Reset inertia between independent stills. Mouth levels must share the
      // same neutral hair and shoulders, regardless of the previous action.
      t += 200;
      model.spring.advance(t, p.headRoll + p.headX);
      model.render(p, t);
      c.fillStyle = "#efe9f5";
      c.fillRect(0, 0, 320, 240);
      if (bg) {
        const k = Math.max(320 / bg.width, 240 / bg.height);
        c.drawImage(bg, (320 - k * bg.width) / 2, (240 - k * bg.height) / 2, k * bg.width, k * bg.height);
      }
      c.drawImage(gl, 160 - cx * w, 116 - cy * h, w, h);
      frames[key] = c.canvas.toDataURL("image/jpeg", 0.86).split(",")[1];
    }
    take("idle");
    take("blink", "sleep");
    take("listen", "recording");
    take("think", "think");
    take("speak", "playing");
    take("half", "playing", 0.5);
    take("open", "playing", 1);
    take("petted", "idle", 0, "pet");
    take("held", "idle", 0, "hold");
    take("poked", "idle", 0, "poke");
    take("shake", "idle", 0, "shake");
    return frames;
  } finally {
    model.dispose();
    gl.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
export async function flatFrames(s: Skin, src: (h: string) => string, crop: number[]) {
  const c = surface(320, 240),
    frames: Frames = {};
  const [cx, cy, z] = crop;
  const bg = s.scene ? await picture(src(s.scene)) : null;
  for (const [key, hash] of Object.entries({
    idle: s.idle || s.portrait,
    blink: s.closed,
    listen: s.listen,
    think: s.think,
    speak: s.speak,
  })) {
    if (!hash) continue;
    const img = await picture(src(hash)),
      w = 320 / z,
      h = (w * img.height) / img.width;
    c.fillStyle = "#efe9f5";
    c.fillRect(0, 0, 320, 240);
    if (bg) {
      const k = Math.max(320 / bg.width, 240 / bg.height);
      c.drawImage(bg, (320 - bg.width * k) / 2, (240 - bg.height * k) / 2, bg.width * k, bg.height * k);
    }
    c.drawImage(img, 160 - cx * w, 116 - cy * h, w, h);
    frames[key] = c.canvas.toDataURL("image/jpeg", 0.86).split(",")[1];
  }
  return frames;
}
export function Core({
  s,
  src,
  update,
  onBake,
}: {
  s: Skin;
  src: (s: string) => string;
  update?: (r: Rig) => void;
  onBake?: (f: Frames) => void;
}) {
  const r = s.rig;
  const bundled = bundledCharacter(s);
  const [open, show] = useState(false);
  const [adjust, cropTo] = useState([0.5, 0.32, 1]);
  const [frames, set] = useState<Frames>({}),
    [key, choose] = useState("idle");
  useEffect(() => {
    if (!bundled || !open) return;
    choose("idle");
    let active = true;
    api<Frames>("/appearance/presets/" + bundled).then(f => { if (active) set(f); }).catch(() => {});
    return () => { active = false; };
  }, [open, bundled, JSON.stringify(r), s.portrait, s.scene]);
  return (
    <details onToggle={e => show(e.currentTarget.open)}>
      <summary>CoreS3 · 320 × 240 · JPEG</summary>
      <select aria-label="设备编码">
        <option>自动 · JPEG</option>
        <option>JPEG</option>
        <option disabled>RGB565 · 待真机验证</option>
        <option disabled>混合 · 待真机验证</option>
      </select>
      {["横向", "纵向", "视野"].map((name, i) => (
        <label>
          {name}
          <input
            type="range"
            min={i === 2 ? 0.25 : 0}
            max={i === 2 ? 3 : 1}
            step=".01"
            value={(r?.crop ?? adjust)[i]}
            onChange={(e) => {
              const crop = (r?.crop ?? adjust).slice() as Rig["crop"];
              crop[i] = +e.currentTarget.value;
              if (r && update) update({ ...r, crop });
              else {
                cropTo(crop);
                set({});
                onBake?.({});
              }
            }}
          />
        </label>
      ))}
      <Btn
        onClick={async () => {
          let f: Frames;
          if (r) {
            try {
              f = await bake(src(s.portrait), src(s.scene), r, src, s.portrait);
            } catch (e) {
              if (!confirm(String(e) + "，改用插画烘焙？")) return;
              f = await flatFrames(s, src, r.crop);
            }
          } else f = await flatFrames(s, src, adjust);
          set(f);
          onBake?.(f);
        }}
      >
        烘焙设备预览
      </Btn>
      {frames[key] && (
        <>
          <div style={{ position: "relative", width: 320, color: "white", background: "#000" }}>
            <img width="320" height="240" alt="设备预览" src={"data:image/jpeg;base64," + frames[key]} />
            <span style={{ position: "absolute", top: 4, left: 8, textShadow: "0 1px 2px black" }}>
              {s.name} · {key}　▂▃▅
            </span>
            <div style={{ position: "absolute", bottom: 4, width: "100%", background: "#0008", padding: 10 }}>
              聊天字幕安全区
            </div>
          </div>
          {Object.keys(frames).map((k) => (
            <Btn small onClick={() => choose(k)}>
              {k} {Math.ceil(atob(frames[k]).length / 1024)}K
            </Btn>
          ))}
          <p>
            去重后 {[...new Set(Object.values(frames))].reduce((n, f) => n + atob(f).length, 0)} 字节 ·
            当前使用 JPEG 多帧播放。RGB565 尚未通过实机验证。此处为本地预览，同步结果见设备页。
          </p>
        </>
      )}
    </details>
  );
}
