import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { openPage } from "./webdom.ts";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const never = () => new Promise<Response>(() => {});

describe("看直播：停了就真的停（不再续期，不然设备摄像头一直开着）", () => {
  /** 记下发给设备的 start / stop；gate = 压着「开始」的回应 */
  function live(page: string, frame: () => Promise<Response> = never) {
    const acts: string[] = []; let gate: Promise<void> | null = null, open = () => {};
    const p = openPage(page, async (u, o) => {
      if (u.startsWith("/api/monitor/stream")) { acts.push(JSON.parse(o.body).action); if (gate) await gate; return json({}); }
      if (u.startsWith("/stream/")) return frame();
      return json({});
    });
    return { ...p, acts, hold: () => { gate = new Promise((r) => { open = r; }); }, release: () => { gate = null; open(); } };
  }
  /** 停下以后过两分钟：最后一条是 stop，没有再 start */
  const stopped = async (acts: string[]) => { await tick(120_000); expect(acts.at(-1)).toBe("stop"); };

  it("手机页：双击「开始看」再点停止", async () => {
    const p = live("app.html"); p.el("devSel").value = "cores3";
    p.el("liveBtn").click(); p.el("liveBtn").click(); await tick();
    if (p.run("H.live")) { p.el("liveBtn").click(); await tick(); }
    await stopped(p.acts);
    p.el("liveBtn").click(); await tick(50_000);                      // 还能再开，开着的时候照常续期
    expect(p.acts.slice(-3)).toEqual(["start", "start", "start"]);
  });
  it.each([["app.html", "liveBtn", "stopLive()"], ["monitor.html", "btnLive", "stopStream()"]])("%s：点了开始、还没回应就停掉", async (page, btn, stop) => {
    const p = live(page); p.el("devSel").value = "cores3"; await tick();
    p.hold(); p.el(btn).click(); await tick();
    p.run(stop); p.release(); await tick();
    await stopped(p.acts);
  });
  it("监控页：取画面断一下会接着取；一直取不到就停掉直播，不会画面冻住还开着摄像头", async () => {
    let n = 0;
    const p = live("monitor.html", () => (++n === 1 ? Promise.reject(new Error("断网")) : never())); await tick();
    p.el("btnLive").click(); await tick(5000);
    expect(n).toBe(2);
    expect(p.run("streaming")).toBe(true);
    const q = live("monitor.html", () => Promise.reject(new Error("断网"))); await tick();
    q.el("btnLive").click(); await tick(1000);
    await stopped(q.acts);
    expect(q.run("streaming")).toBe(false);
    expect(q.el("shotStatus").textContent).toContain("断网");
  });
});

describe("手机页：一轮对话", () => {
  const paired = (fetch: any, extra = {}) => { const p = openPage("app.html", fetch, extra); p.run('S.me={id:"phone-1",name:"p"}; S.token="kc_x"'); return p; };
  const accepted = () => new Response(null, { status: 202, headers: { "X-Reply-Id": "r1" } });

  it("发出去还没回应就点取消：拿到编号后补发取消", async () => {
    let go!: (r: Response) => void; const calls: string[] = [];
    const p = paired(async (u: string) => { calls.push(u); return u === "/chat-vision" ? new Promise((r) => { go = r; }) : new Response(null, { status: 204 }); });
    p.run('converse({ text: "你好" })'); await tick();
    p.run("cancelTurn()"); go(accepted()); await tick();
    expect(calls).toContain("/chat/cancel/r1");
    expect(p.run("S.busy")).toBe(false);
  });
});

describe("手机页：等回复时断网", () => {
  it("断一两次接着等；一直连不上才报错", async () => {
    let n = 0, bad = 2;
    const p = openPage("app.html", async (u: string) => {
      if (u === "/chat-vision") return new Response(null, { status: 202, headers: { "X-Reply-Id": "r1" } });
      if (u.startsWith("/chat/reply/")) { if (n++ < bad) throw new Error("Failed to fetch"); return new Response(null, { status: 204, headers: { "X-Reply-Done": "1" } }); }
      return u === "/chat/last" ? json({ reply: "明天晴" }) : json({});
    });
    p.run('S.me={id:"phone-1",name:"p"}; S.token="kc_x"; converse({ text: "天气" })'); await tick(30_000);
    expect(p.el("log").textContent).toContain("明天晴");
    n = 0; bad = 99;
    p.run('converse({ text: "天气" })'); await tick(60_000);
    expect(p.el("log").textContent).toContain("出错了：Failed to fetch");
    expect(p.run("S.busy")).toBe(false);
  });
});

describe("手机页：推送", () => {
  const paired = (fetch: any, extra = {}) => { const p = openPage("app.html", fetch, extra); p.run('S.me={id:"phone-1",name:"p"}; S.token="kc_x"'); return p; };

  it("连接被浏览器彻底关掉（经反向代理时服务端重启会先回 502）：隔几秒自己再连；页面切到后台时不连", async () => {
    const p = paired(async () => json({ approvals: [] }));
    p.run("connectEvents()");
    const drop = async () => { const s = p.sources.at(-1); s.readyState = 2; s.onerror(); await tick(10_000); };
    await drop(); expect(p.sources).toHaveLength(2);
    await drop(); expect(p.sources).toHaveLength(3);
    p.doc.hidden = true;
    await drop(); expect(p.sources).toHaveLength(3);
  });
});

it("手机页：推送的音频已经被取走 / 清掉（404）：文字照样显示", async () => {
  const p = openPage("app.html", async (u: string) => (u.startsWith("/push-audio") ? new Response("", { status: 404 }) : json({})));
  p.run('S.me={id:"phone-1",name:"p"}; S.token="kc_x"; S.pending.push({ url: "/push-audio/a.wav", text: "该吃药了" }); drainPushes()'); await tick();
  expect(p.el("log").textContent).toContain("该吃药了");
});

it("手机页：开启通知时服务端没收下：说没开成，浏览器那边的订阅也退掉", async () => {
  let sub: any = null;
  const reg = { pushManager: { subscribe: async () => (sub = { toJSON: () => ({}), endpoint: "e", unsubscribe: async () => { sub = null; } }), getSubscription: async () => sub } };
  const sw = { register: async () => reg, ready: Promise.resolve(reg), getRegistration: async () => reg, addEventListener() {} };
  const p = openPage("app.html", async (u: string) => (u.endsWith("push-subscribe") ? json({ error: "订阅不对" }, 400) : json({ key: "AAAA" })),
    { Notification: { requestPermission: async () => "granted", permission: "granted" }, PushManager: class {}, isSecureContext: true, navigator: { userAgent: "", serviceWorker: sw } });
  p.run('S.me={id:"phone-1",name:"p"}; S.token="kc_x"');
  p.el("pushBtn").click(); await tick(100);
  expect(p.el("pushHint").textContent).toContain("没开成：订阅不对");
  expect(sub).toBe(null);
});

it("手机页：她要的照片读不出来：下一张是主人自己选的，不会直接发出去", async () => {
  const p = openPage("app.html", async () => json({}), { badImage: true, bad: new Blob(["x"]) });
  p.run("S.autoSendPhoto = true; attachPhoto(bad)"); await tick();
  expect(p.doc.querySelector(".toast").textContent).toContain("照片读不出来");
  expect(p.run("S.autoSendPhoto")).toBe(false);
});

it("手机页：等拍照结果时点开一张旧照片：照样等到新拍的", async () => {
  const asked: string[] = []; let ready = false;
  const p = openPage("app.html", async (u: string) => {
    if (u.startsWith("/api/monitor/capture")) return json({ request_id: "abc", status: "pending" });
    if (u.startsWith("/capture-result/")) { asked.push(u); return new Response(ready ? "{}" : null, { status: ready ? 200 : 202 }); }
    return json({});
  });
  p.run('S.me={id:"phone-1",name:"p",devices:[]}; S.token="kc_x"'); p.el("devSel").value = "cores3";
  p.run("refreshHome = async () => {}; capture(false)"); await tick(1500);
  p.run('showPhoto("/old.jpg", "")'); await tick(1000); ready = true; await tick(2000);
  expect(new Set(asked)).toEqual(new Set(["/capture-result/abc"]));
  expect(p.el("photoImg").src).toContain("/photo/abc");
});
