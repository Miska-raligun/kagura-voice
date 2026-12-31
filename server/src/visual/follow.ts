import fs from "node:fs";
import path from "node:path";
import type { Ctx } from "../ctx.ts";
import { sha } from "./core.ts";
import { defaultTarget } from "./bundled.ts";
import { readSkins } from "../skins.ts";
type Mode = "off" | "visual" | "full";
type Target = {
  mode: Mode;
  owner: string;
  expires: number;
  bindings: Record<string, string>;
  selectionSeq: number;
  agent: string;
  role: string;
  manifestHash: string;
  visualId: string;
  revision: number;
  state: string;
  error: string;
  bytes: number;
  total: number;
  current?: string;
  preset?: "kagura" | "rin";
  previousRole?: string;
  paused?: boolean;
};
const states = ["queued", "downloading", "verified", "active"];
export class Follow {
  constructor(
    readonly ctx: Ctx,
    readonly dir: (agent: string) => string,
  ) {}
  private file(dev: string) {
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(dev)) throw Error("设备编号无效");
    return path.join(this.ctx.cfg.dataDir, "visual-follow", sha(dev) + ".json");
  }
  get(dev: string): Target {
    const f = this.file(dev);
    if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, "utf8"));
    return {
      mode: "off",
      owner: "",
      expires: 0,
      bindings: {},
      selectionSeq: 0,
      agent: "",
      role: "",
      manifestHash: "",
      visualId: "",
      revision: 0,
      state: "off",
      error: "",
      bytes: 0,
      total: 0,
    };
  }
  private save(dev: string, t: Target, notify = false) {
    const f = this.file(dev);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f + ".tmp", JSON.stringify(t));
    fs.renameSync(f + ".tmp", f);
    if (notify && this.ctx.mqtt.ok)
      this.ctx.mqtt.publish("kagura/cmd/" + dev, {
        action: "visual",
        device: dev,
        selectionSeq: t.selectionSeq,
        visualId: t.visualId,
        revision: t.revision,
        manifestHash: t.manifestHash,
      });
    return t;
  }
  configure(dev: string, d: { owner: string; mode: Mode; agent: string; preset?: Target["preset"]; role?: string; confirmed?: boolean }) {
    const prev = this.get(dev);
    if (d.preset !== undefined && (d.mode !== "visual" || !["kagura", "rin"].includes(d.preset)))
      throw Error("预设试用仅支持外观跟随");
    if (d.mode !== "off" && !d.agent) throw Error("请先选择智能体");
    if (!["visual", "full", "off"].includes(d.mode) || typeof d.owner !== "string" || !/^[-a-z0-9]{12,64}$/i.test(d.owner))
      throw Error("配置无效");
    if (d.mode !== "off" && this.ctx.hb.devices.get(dev)?.data.visual !== 1) throw Error("请先单独确认升级固件");
    if (d.mode !== "off" && prev.owner !== d.owner && prev.expires > Date.now()) throw Error("其他窗口正在控制此设备");
    if (d.mode === "full" && (d.confirmed !== true || typeof d.role !== "string" || this.ctx.roles.find(d.role)?.agent !== d.agent))
      throw Error("请选择并确认此 Agent 对应的角色");
    const bindings = d.mode === "full" ? { ...prev.bindings, [d.agent]: d.role! } : {};
    return this.queue(
      dev,
      { ...prev, owner: d.mode === "off" ? "" : d.owner, mode: d.mode, bindings, paused: false },
      d.agent, d.preset,
    );
  }
  choose(dev: string, owner: string, agent: string) {
    const t = this.get(dev);
    if (!owner || t.owner !== owner || t.expires < Date.now() || t.paused || t.mode === "off")
      throw Error("请在设备页重新取得控制权");
    return this.queue(dev, t, agent);
  }
  pause(dev: string) {
    const t = this.get(dev);
    if (t.mode !== "off" && !t.paused) this.queue(dev, { ...t, paused: true, expires: 0, owner: "" }, "");
  }
  private queue(dev: string, t: Target, id: string, preset?: Target["preset"]) {
    const agent = t.mode === "off" || t.paused ? "" : id;
    const bound = !!agent && t.mode === "full" && Object.hasOwn(t.bindings, agent);
    const role = bound ? t.bindings[agent] : "";
    const dir = agent ? this.dir(agent) : "";
    const saved = agent && !preset ? readSkins(dir)[0] : undefined;
    const rev = !agent ? undefined : saved?.core ? saved : defaultTarget(dir, agent, preset, saved?.skin);
    // Reject before changing the target: an empty manifest is an explicit reset on firmware.
    if (agent && !rev?.core) throw Error(agent + " 尚无设备包。可在设备页试用内置动画，或在工坊烘焙后应用外观。");
    if (agent && t.mode === "full" && (!bound || this.ctx.roles.find(role)?.agent !== agent))
      throw Error("请先绑定对话角色");
    const core = rev?.core;
    return this.save(
      dev,
      {
        ...t,
        agent, preset,
        role: core ? role : "",
        previousRole: this.ctx.roles.get(dev).id,
        expires: t.owner ? Date.now() + 300000 : 0,
        selectionSeq: t.selectionSeq + 1,
        manifestHash: core?.manifestHash ?? "",
        revision: rev?.version ?? 0,
        visualId: rev?.visualId ?? "",
        bytes: 0,
        total: core?.bytes ?? 0,
        state: "queued",
        error: "",
      },
      true,
    );
  }
  reconcile(dev: string, seq: number, hash: string) {
    const t = this.get(dev);
    if (!t.selectionSeq || t.state === "failed") return false;
    if (t.state === "active") {
      if (seq === t.selectionSeq && hash === t.manifestHash) return false;
      this.save(dev, { ...t, state: "queued", bytes: 0, current: undefined });
    }
    return true;
  }
  target(dev: string, asset?: string) {
    const t = this.get(dev);
    if (!t.selectionSeq) throw Error("没有目标");
    const { selectionSeq, manifestHash } = t;
    const dir = manifestHash ? path.join(this.dir(t.agent), "portraits") : "";
    const body = dir ? fs.readFileSync(path.join(dir, manifestHash + ".json"), "utf8") : "";
    if (asset !== undefined) {
      if (
        !body ||
        !/^[a-f0-9]{64}$/.test(asset) ||
        !Object.values<string[]>(JSON.parse(body).files).some((v) => v[0] === asset)
      )
        throw Error("非目标资源");
      return fs.readFileSync(path.join(dir, asset));
    }
    return { selectionSeq, manifestHash, body };
  }
  ack(dev: string, d: { selectionSeq: number; manifestHash: string; state: string; bytes?: number; error?: string }) {
    const t = this.get(dev);
    if (
      !t.selectionSeq ||
      t.selectionSeq !== d.selectionSeq ||
      t.manifestHash !== d.manifestHash ||
      ![...states, "failed"].includes(d.state)
    )
      throw Error("目标已改变");
    if (t.state === "active" && d.state === "active") return {};
    if (t.state === "active") throw Error("已经激活");
    if (
      t.state === "failed" ||
      (d.state !== "failed" && states.indexOf(d.state) < states.indexOf(t.state)) ||
      (d.state === "active" && t.state !== "verified")
    )
      throw Error("无效回执");
    // The default role can have id "". A paused or visual-only target must
    // never set the conversation role, even if that empty ID exists.
    const full = t.mode === "full" && !t.paused && !!t.agent && !!t.manifestHash;
    if (d.state === "verified" && full) {
      const roles = this.ctx.roles;
      if (
        roles.find(t.role)?.agent !== t.agent ||
        ![t.previousRole, t.role].includes(roles.get(dev).id) ||
        !roles.set(dev, t.role)
      )
        throw Error("对话角色已变更");
    }
    if (d.state === "failed") {
      if (t.state === "verified" && full && t.previousRole !== undefined && this.ctx.roles.get(dev).id === t.role)
        this.ctx.roles.set(dev, t.previousRole);
      t.error = String(d.error || "同步失败").slice(0, 120);
    }
    if (d.state === "active") {
      t.current = t.manifestHash ? t.agent : "";
      t.bytes = t.total;
    } else if (d.state === "downloading" && Number.isSafeInteger(d.bytes))
      t.bytes = Math.min(t.total, Math.max(t.bytes, d.bytes!));
    this.save(dev, { ...t, state: d.state });
    return d.state === "verified" && full ? { switchRole: true, role: t.role } : {};
  }
}
export function pauseFollow(ctx: Ctx, dev: string) {
  new Follow(ctx, () => "").pause(dev);
}
