import { mount } from "./model.tsx";
import { useEffect, useRef, useState } from "preact/hooks";
import type { Skin } from "../../src/appearance.ts";
import { sample, clamp, type Activity, type Reaction, type Pose } from "../../src/visual/driver.ts";
import { picture, loadPlanes, RigRenderer } from "./rig.ts";
import { disconnect, level } from "./voice.ts";
export type StageProps = {
  id: string;
  skin: Skin;
  src: (k: string) => string;
  state: Activity;
  name: string;
  override?: Partial<Pose>;
  session?: boolean;
  response?: { kind: "success" | "failure" };
};
function reduced() {
  try {
    return localStorage.getItem("kg-reduce") === "1" || matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}
export function Stage(p: StageProps) {
  const { skin: s, state, id } = p;
  const img = useRef<HTMLImageElement>(null),
    canvas = useRef<HTMLCanvasElement>(null);
  const still = p.src(s.portrait),
    closed = p.src(s.closed || "");
  const frame = p.src(
    s[
      state === "tool" || state === "approval"
        ? "think"
        : state === "recording"
          ? "listen"
          : state === "playing"
            ? "speak"
            : state === "sleep"
              ? "idle"
              : state
    ] || s.portrait,
  );
  const [bad, setBad] = useState("");
  const [reduce, setReduce] = useState(reduced);
  const [status, report] = useState("静态");
  const [attempt, retry] = useState(0);
  const latest = useRef(p);
  latest.current = p;
  const dynamic = s.motion && s.motion !== "static" && !reduce;
  const useRig = dynamic && !!still && s.motion !== "sprites" && s.rig;
  const signature = JSON.stringify([useRig, s.model, s.mapping]);
  useEffect(() => {
    const target = canvas.current,
      el = img.current;
    if (!target || !el || typeof IntersectionObserver === "undefined") return;
    const abort = new AbortController();
    let alive = true,
      visible = false,
      raf = 0,
      t = 0,
      last = 0,
      renderer:
        | {
            ratio: number;
            hit: (x: number, y: number) => boolean;
            render: (p: Pose, t: number, state?: string) => void;
            dispose: () => void;
          }
        | undefined;
    let x = 0,
      y = 0,
      gx = 0,
      gy = 0,
      start = -2000,
      down = 0,
      px = 0,
      py = 0,
      reaction: Reaction | undefined;
    let blink = false,
      ready = false;
    const rect = () => target.getBoundingClientRect();
    const local = (e: PointerEvent) => {
      const r = rect(),
        ratio = renderer?.ratio || 1,
        w = Math.min(r.width, r.height * ratio),
        h = w / ratio;
      return [(e.clientX - r.left - (r.width - w) / 2) / w, (e.clientY - r.bottom + h) / h];
    };
    const centre = () => { x = y = down = 0; };
    const follow = (e: PointerEvent) => {
      if (!visible || e.buttons || e.pointerType === "touch") return;
      if (p.session) {
        // Use the whole viewport for gaze. Hit testing still belongs to the canvas.
        x = clamp(2 * e.clientX / Math.max(1, innerWidth) - 1);
        y = clamp(2 * e.clientY / Math.max(1, innerHeight) - 1);
      } else {
        const [u, v] = local(e);
        x = clamp(2 * u - 1);
        y = clamp(2 * v - 1);
      }
    };
    if (dynamic && p.session) {
      window.addEventListener("pointermove", follow, true);
      window.addEventListener("blur", centre);
      document.documentElement.addEventListener("pointerleave", centre);
      target.onpointerleave = () => { down = 0; };
    } else if (dynamic) {
      target.onpointermove = follow;
      target.onpointerleave = centre;
    }
    target.onpointercancel = () => {
      down = 0;
    };
    target.onpointerdown = (e) => {
      if (e.button === 0) {
        down = performance.now();
        px = e.clientX;
        py = e.clientY;
      }
    };
    target.onpointerup = (e) => {
      if (!down || Math.hypot(e.clientX - px, e.clientY - py) > 9 || t - start < 1000 || window.getSelection()?.toString())
        return;
      const [u, v] = local(e);
      if (u < 0 || u > 1 || v < 0 || v > 1) return;
      reaction = performance.now() - down > 550 ? "hold" : renderer?.hit(u, v) ? "pet" : "poke";
      start = t;
      down = 0;
    };
    let previous = p.response, priorState = p.state;
    let smooth: Pose | undefined;
    let quality = 1, slow = 0, next = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (now + 0.5 < next) return;
      const interval = renderer instanceof RigRenderer && quality === 1 ? 1000 / 60 : 1000 / 30;
      next = Math.max(next + interval, now + interval * 0.5);
      if (!last || now - last > 100) next = now + interval;
      const dt = last ? Math.min(100, now - last) : 0;
      if (renderer instanceof RigRenderer && quality > .5 && target.height > 420) {
        slow = dt > 55 ? slow + 1 : Math.max(0, slow - 1);
        if (slow >= 10) {
          quality = Math.max(.5,quality * .7);
          slow = 0;
          resize();
        }
      }
      last = now;
      t += dt;
      gx += (x - gx) * (1 - Math.exp(-dt / 68));
      gy += (y - gy) * (1 - Math.exp(-dt / 68));
      const current = latest.current;
      if (previous !== current.response) {
        previous = current.response;
        if (previous) { reaction = previous.kind; start = t; }
      }
      if (t - start >= 1100 || (priorState !== "think" && current.state === "think" && (reaction === "success" || reaction === "failure")))
        reaction = undefined;
      priorState = current.state;
      const pose = sample(t, current.state, 17, level(id, dt), gx, gy, reaction, t - start);
      if (smooth) {
        for (const k of ["headRoll","headX","headY","bodyLean","browL","browR","smile","blush","gazeX","gazeY"] as const)
          pose[k] = smooth[k] + (pose[k] - smooth[k]) * (1 - Math.exp(-dt / (k === "bodyLean" ? 235 : k.startsWith("gaze") ? 38 : 125)));
      }
      smooth = pose;
      if (renderer)
        try {
          renderer.render(Object.assign(pose, current.override), t, reaction ?? current.state);
        } catch {
          ready = false;
          sync();
          target.hidden = true;
          el.hidden = false;
          report("渲染失败 · 静态");
        }
      else if (blink) {
        const ref = current.skin[current.state as "idle"] || current.skin.portrait;
        const next = pose.eyeOpenL < 0.5 ? closed : current.src(ref);
        if (next && el.getAttribute("src") !== next) el.src = next;
      }
    };
    const sync = () => {
      cancelAnimationFrame(raf);
      next = last = 0;
      if (alive && visible && !document.hidden && ready && dynamic) raf = requestAnimationFrame(tick);
      else disconnect(id);
    };
    const resize = () => {
      if (!renderer) return;
      const dpr = Math.min(devicePixelRatio, 2) * quality;
      const h = Math.max(
        1,
        Math.round(
          Math.min(
            1536,
            target.parentElement!.clientHeight * dpr,
            (target.parentElement!.clientWidth * dpr) / renderer.ratio,
          ),
        ),
      );
      target.width = Math.round(h * renderer.ratio);
      target.height = h;
    };
    const parent = target.parentElement!;
    let startLoad: (() => void) | undefined;
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting;
      if (visible && startLoad) {
        startLoad();
        startLoad = undefined;
      }
      sync();
    });
    const ro = new ResizeObserver(resize);
    const lost = (e: Event) => {
      e.preventDefault();
      ready = false;
      sync();
      target.hidden = true;
      el.hidden = false;
      report("静态 · WebGL 已中断");
    };
    const restore = () => retry((n) => n + 1);
    target.addEventListener("webglcontextlost", lost);
    target.addEventListener("webglcontextrestored", restore);
    el.hidden = false;
    target.hidden = true;
    report(reduce ? "静态 · 减弱" : "静态");
    if (dynamic) {
      io.observe(parent);
      ro.observe(parent);
      document.addEventListener("visibilitychange", sync);
      startLoad = async () => {
        let reason = "";
        if (s.motion === "cubism" && !s.model) reason = "未导入已绑定模型";
        if ((s.motion === "cubism" || (s.motion === "auto" && !useRig)) && s.model)
          try {
            const actor = await mount(target, id, s, abort.signal);
            if (!alive) {
              actor.dispose();
              return;
            }
            renderer = actor;
            resize();
            actor.render(sample(0, "idle"), 0, "idle");
            target.hidden = false;
            el.hidden = true;
            ready = true;
            report("标准 Live2D");
            sync();
            return;
          } catch (e) {
            if (!alive) return;
            reason = String(e);
            renderer?.dispose();
            renderer = undefined;
          }
        if (useRig)
          try {
            const im = await picture(still),
              overlays = await loadPlanes(useRig, p.src);
            if (!alive) return;
            const rig = new RigRenderer(target, im, useRig, overlays, s.portrait);
            renderer = rig;
            resize();
            renderer.render(sample(0, "idle"), 0);
            target.hidden = false;
            el.hidden = true;
            ready = true;
            report(
              (reason ? reason + " · " : "") +
                "自研 Rig2D · " +
                (rig.bytes / 1048576).toFixed(1) +
                " MiB" +
                (rig.missing.length ? " · 缺 " + rig.missing.join("/") : ""),
            );
            sync();
            return;
          } catch (e) {
            reason = String(e);
            renderer?.dispose();
            renderer = undefined;
          }
        if (closed)
          try {
            await picture(closed);
            if (!alive) return;
            ready = blink = true;
            sync();
          } catch {
            reason = "闭眼帧不可用";
          }
        if (alive)
          report((blink ? "动态插画" : "静态") + " · " + (reason || (!useRig && s.motion === "rig2d" ? "待绑定" : "兼容")));
      };
    }
    return () => {
      alive = false;
      abort.abort();
      if (dynamic && p.session) {
        window.removeEventListener("pointermove", follow, true);
        window.removeEventListener("blur", centre);
        document.documentElement.removeEventListener("pointerleave", centre);
      }
      cancelAnimationFrame(raf);
      io.disconnect();
      ro.disconnect();
      disconnect(id);
      document.removeEventListener("visibilitychange", sync);
      target.removeEventListener("webglcontextlost", lost);
      target.removeEventListener("webglcontextrestored", restore);
      renderer?.dispose();
      if (renderer && !target.isConnected) target.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
      target.onpointermove =
        target.onpointerleave =
        target.onpointerup =
        target.onpointerdown =
        target.onpointercancel =
          null;
    };
  }, [id, still, signature, closed, reduce, s.motion, attempt, p.session]);
  const url = (s.motion === "static" || frame === bad ? still : frame) || "";
  return (
    <>
      <img ref={img} class="art" src={url||undefined} style={url?undefined:{display:"none"}} alt={p.name} onError={() => setBad(url)} />
      {!url&&!status.startsWith("标准 Live2D")&&<span class="portrait-placeholder">{p.name || id}</span>}
      <canvas ref={canvas} class="art rig" data-activity={p.state} aria-label={p.name} hidden />
      {s.motion && (
        <button
          class="engine"
          title="切换减弱动效"
          onClick={() => {
            setReduce(!reduce);
            try {
              localStorage.setItem("kg-reduce", reduce ? "0" : "1");
            } catch {}
          }}
        >
          {status}
        </button>
      )}
      {s.motion && /失败|中断|未安装|不可用/.test(status) && (
        <button style={{ position: "absolute", left: 8, top: 8 }} onClick={() => retry((n) => n + 1)}>
          重试
        </button>
      )}
    </>
  );
}
