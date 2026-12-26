import { describe, it, expect, vi } from "vitest";
import path from "node:path";
import { Outbox, type PushPolicy, type RolePush } from "../src/agent/outbox.ts";
import { Roles } from "../src/roles.ts";
import { tmpdir } from "./helpers.ts";
import fs from "node:fs";
import { Reminders } from "../src/jobs/reminders.ts";

function setup(o: { presence?: "home" | "away" | null; online?: string[]; role?: Record<string, string>; policy?: PushPolicy; rolePush?: RolePush; file?: string; phones?: string[] } = {}) {
  const st = { presence: o.presence === undefined ? "home" : o.presence, online: o.online ?? ["cores3"], role: o.role ?? { cores3: "main" } as Record<string, string>,
    policy: o.policy ?? "presence" as PushPolicy, rolePush: o.rolePush ?? "hold" as RolePush, busy: false, pushed: [] as any[] };
  const box = new Outbox({
    policy: () => st.policy, rolePush: () => st.rolePush, presence: () => st.presence,
    onlineDevices: () => st.online, knownDevices: () => ["cores3", "kitchen", ...(o.phones ?? [])],
    portable: (d) => (o.phones ?? []).includes(d),
    roleAgent: (d) => st.role[d] ?? "main", hasRole: (a) => a !== "norole", busy: () => st.busy,
    push: async (text, dev, agentId) => { st.pushed.push({ text, dev, agentId }); return true; },
  }, o.file);
  return { box, st };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("出口：播不播按策略，由系统决定", () => {
  it("presence：在家播、不在家不播；在家状态未知按在家", async () => {
    const { box, st } = setup();
    expect(await box.say({ text: "早上好", agentId: "main", source: "job" })).toEqual({ played: true, device: "cores3" });
    st.presence = "away";
    expect(await box.say({ text: "该吃药了", agentId: "main", source: "job" })).toEqual({ played: false, reason: "away" });
    st.presence = null;
    expect((await box.say({ text: "关火", agentId: null, source: "reminder" })).played).toBe(true);
    expect(st.pushed.map((p) => p.text)).toEqual(["早上好", "关火"]);
  });

  it("always 不在家也播；never 一律不播", async () => {
    const { box, st } = setup({ presence: "away", policy: "always" });
    expect((await box.say({ text: "a", agentId: "main", source: "x" })).played).toBe(true);
    st.policy = "never"; st.presence = "home";
    expect(await box.say({ text: "b", agentId: "main", source: "x" })).toEqual({ played: false, reason: "policy" });
  });

  it("选设备：点名的 → 当前就是这个角色的 → 任意在线", async () => {
    const { box } = setup({ online: ["cores3", "kitchen"], role: { cores3: "main", kitchen: "mio" } });
    expect(box.pick("mio")).toBe("kitchen");
    expect(box.pick("other")).toBe("cores3");
    expect(box.pick("mio", "fresh")).toBe("fresh");              // 还没发过心跳的新设备照样推
  });

  it("点名的设备见过但掉线了 → 换一台在线的；一台都没有就不播", async () => {
    const { box, st } = setup({ online: ["kitchen"] });
    expect((await box.say({ text: "x", agentId: "main", device: "cores3", source: "job" })).device).toBe("kitchen");
    st.online = [];
    expect(await box.say({ text: "y", agentId: "main", device: "cores3", source: "job" })).toEqual({ played: false, reason: "no-device" });
  });
});

describe("出口：设备当前不是说话的角色", () => {
  it("hold（默认）：留着，切到这个角色时（设备空闲、问候之后）播；多条合成一段；mirror 的不留", async () => {
    const roles = new Roles([{ id: "", name: "神乐", agent: "main", per: 111 }, { id: "mio", name: "小澪", agent: "mio", per: 4 }] as any, path.join(tmpdir("ob-roles"), "roles.json"));
    const { box, st } = setup();
    st.role = new Proxy({}, { get: (_t, d: string) => roles.get(d).agent }) as any;
    roles.onSwitch = (dev) => box.flush(dev, 10);
    expect(await box.say({ text: "第一句", agentId: "mio", source: "a" })).toMatchObject({ played: false, held: true, device: "cores3" });
    await box.say({ text: "第二句", agentId: "mio", source: "b" });
    expect(await box.say({ text: "聊天回复", agentId: "mio", mirror: true, source: "im" })).toMatchObject({ played: false, reason: "role" });
    await box.say({ text: "神乐的", agentId: "main", source: "c" });
    await box.say({ text: "没有角色的 agent 用当前形象说", agentId: "norole", source: "d" });
    expect(st.pushed.map((p) => p.text)).toEqual(["神乐的", "没有角色的 agent 用当前形象说"]);
    expect(box.heldFor("cores3").length).toBe(2);
    st.busy = true;
    roles.set("cores3", "mio");
    await wait(300);
    expect(st.pushed.length).toBe(2);              // 设备还在对话里，等它空下来
    st.busy = false;
    await wait(1300);
    expect(st.pushed.at(-1)).toEqual({ text: "有2条留言。第一句。第二句", dev: "cores3", agentId: "mio" });
    expect(box.heldFor().length).toBe(0);
  });

  it("switch：照样推（推送带 role，设备临时换图）", async () => {
    const { box, st } = setup({ rolePush: "switch" });
    expect((await box.say({ text: "我是小澪", agentId: "mio", source: "job" })).played).toBe(true);
    expect(st.pushed).toEqual([{ text: "我是小澪", dev: "cores3", agentId: "mio" }]);
  });

  it("留言落盘，重启后还在", async () => {
    const file = path.join(tmpdir("ob-persist"), "held.json");
    const { box } = setup({ file });
    await box.say({ text: "给小澪", agentId: "mio", source: "x" });
    expect(setup({ file }).box.heldFor("cores3").map((h) => h.text)).toEqual(["给小澪"]);
  });
});

describe("出口：手机（页面开着才算在线）", () => {
  const phones = ["phone-1"];
  it("在家：CoreS3 和手机都绑着同一个角色 → 只在 CoreS3 上说（不两边一起响）", async () => {
    const { box, st } = setup({ online: ["cores3", "phone-1"], role: { cores3: "main", "phone-1": "main" }, phones });
    expect(await box.say({ text: "早", agentId: "main", source: "job" })).toEqual({ played: true, device: "cores3" });
    expect(st.pushed.map((p) => p.dev)).toEqual(["cores3"]);
  });
  it("不在家：去开着的手机；手机页面没开就不播", async () => {
    const { box, st } = setup({ presence: "away", online: ["cores3", "phone-1"], role: { cores3: "main", "phone-1": "main" }, phones });
    expect(await box.say({ text: "该出发了", agentId: "main", source: "job" })).toEqual({ played: true, device: "phone-1" });
    // 在 CoreS3 上设的提醒，人出门了：转到手机
    expect((await box.say({ text: "提醒", agentId: null, device: "cores3", source: "reminder" })).device).toBe("phone-1");
    st.online = ["cores3"];                       // 手机页面关了
    expect(await box.say({ text: "x", agentId: "main", source: "job" })).toEqual({ played: false, reason: "away" });
    expect(await box.say({ text: "y", agentId: null, device: "phone-1", source: "reminder" })).toEqual({ played: false, reason: "away" });
  });
  it("角色绑在手机上：那个 agent 主动说话去手机（在家也是）", async () => {
    const { box } = setup({ online: ["cores3", "phone-1"], role: { cores3: "main", "phone-1": "mio" }, phones });
    expect((await box.say({ text: "我是小澪", agentId: "mio", source: "job" })).device).toBe("phone-1");
    expect((await box.say({ text: "我是神乐", agentId: "main", source: "job" })).device).toBe("cores3");
  });
  it("顺带朗读（mirror）和传话（relay）不去手机；never 哪都不去", async () => {
    const { box, st } = setup({ presence: "away", online: ["phone-1"], role: { "phone-1": "main" }, phones });
    expect((await box.say({ text: "聊天回复", agentId: "main", mirror: true, source: "im" })).played).toBe(false);
    st.presence = "home"; st.online = ["phone-1"];
    expect((await box.say({ text: "跟家里说一声", agentId: "main", relay: true, source: "announce" })).played).toBe(false);
    st.policy = "never"; st.presence = "away";
    expect(await box.say({ text: "z", agentId: "main", source: "job" })).toEqual({ played: false, reason: "policy" });
    expect(st.pushed).toEqual([]);
  });
});

describe("出口：没处播时发手机通知", () => {
  const withNotify = (o: Parameters<typeof setup>[0]) => {
    const x = setup(o);
    const notes: string[] = [];
    (x.box as any).d.notify = async (text: string) => { notes.push(text); return true; };
    return { ...x, notes };
  };
  it("不在家、手机页面没开：主动说的话改发通知；顺带朗读和传话不发", async () => {
    const { box, notes, st } = withNotify({ presence: "away", phones: ["phone-1"] });
    expect(await box.say({ text: "该吃药了", agentId: "main", source: "job" })).toEqual({ played: false, reason: "away", notified: true });
    await box.say({ text: "聊天回复", agentId: "main", mirror: true, source: "webchat" });
    await box.say({ text: "跟家里说一声", agentId: "main", relay: true, source: "announce" });
    expect(notes).toEqual(["该吃药了"]);
    expect(st.pushed.map((p) => p.text)).toEqual(["跟家里说一声"]);      // 传话照旧在家里的设备上播
  });
  it("有设备能播就不发通知；关了语音推送（never）也不发", async () => {
    const { box, notes, st } = withNotify({});
    await box.say({ text: "早上好", agentId: "main", source: "job" });
    st.policy = "never";
    await box.say({ text: "b", agentId: "main", source: "job" });
    expect(notes).toEqual([]);
  });
});

describe("留言播放", () => {
  const box = (held: any[], push: (t: string) => Promise<boolean>) => {
    const f = path.join(tmpdir("held"), "held.json");
    fs.writeFileSync(f, JSON.stringify(held));
    return { f, o: new Outbox({ policy: () => "always", rolePush: () => "hold", presence: () => "home", onlineDevices: () => ["d"], knownDevices: () => ["d"], roleAgent: () => "mio", hasRole: () => true, busy: () => false, push }, f) };
  };
  const h = (text: string, ageSecs: number) => ({ dev: "d", agentId: "mio", text, at: Date.now() / 1000 - ageSecs, source: "job" });
  it.each([["返回失败", async () => false], ["抛错", async () => { throw new Error("合成失败"); }]])("推送%s：留着下次再播（磁盘上也在）", async (_n, push) => {
    let tried!: () => void; const p = new Promise<void>((r) => (tried = r));
    const { o, f } = box([h("记得关火", 60)], async () => { tried(); return push(); });
    o.flush("d", 0);
    await p;
    await vi.waitFor(() => expect(o.heldFor("d").map((x) => x.text)).toEqual(["记得关火"]));
    expect(fs.readFileSync(f, "utf8")).toContain("记得关火");
  });
  it("超过一天的不播，没过期的照播", async () => {
    const pushed: string[] = [];
    const { o } = box([h("今晚八点开会", 5 * 86400), h("快递到了", 60)], async (t) => { pushed.push(t); return true; });
    o.flush("d", 0);
    await vi.waitFor(() => expect(pushed).toEqual(["快递到了"]));
    expect(o.heldFor("d")).toEqual([]);
  });
});

it("提醒没处播、改发了手机通知：算送到了，不再隔一分钟重发", async () => {
  let notified = 0;
  const o = new Outbox({ policy: () => "presence", rolePush: () => "hold", presence: () => "away", onlineDevices: () => [], knownDevices: () => ["d"], roleAgent: () => "main", hasRole: () => false, busy: () => false, push: async () => true, notify: async () => { notified++; return true; } });
  const r = new Reminders(path.join(tmpdir("rem"), "r.json"), (t, dev) => o.remind(t, dev));
  r.schedule(100, "吃药", "d");
  for (const t of [100, 160, 220, 280]) await r.fireDue(t);
  expect(notified).toBe(1);
});
