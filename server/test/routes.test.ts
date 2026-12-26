// 设备路由：起真的 HTTP 服务、大脑换成记录请求的假货。协议本身在契约测试里；这里盯契约测试看不到的——
// 可信度有没有一路带到大脑、出错时响应头和状态收不收得回来、上传失败会不会毁掉原来的文件
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { Router, Req } from "../src/http/router.ts";
import { Ctx, MAX_AUDIO_BYTES, IP_RATE_MAX } from "../src/ctx.ts";
import { dirs as makeDirs, loadConfig } from "../src/config.ts";
import { Clients } from "../src/clients.ts";
import { FakeProviders } from "../src/fake.ts";
import { StreamHub } from "../src/stream.ts";
import { DeviceFiles } from "../src/devicefiles.ts";
import { AppImages } from "../src/appimages.ts";
import { registerChat } from "../src/routes/chat.ts";
import { registerDevice } from "../src/routes/device.ts";
import { registerDeviceFiles } from "../src/routes/devicefiles.ts";
import { silentWav } from "../src/util/wav.ts";
import type { ChatRequest } from "../src/brain/types.ts";
import { tmpdir } from "./helpers.ts";
import { registerMonitor } from "../src/routes/monitor.ts";

let ctx: Ctx, server: http.Server, base: string, voice: FakeProviders, asked: ChatRequest[], published: any[], files: DeviceFiles;
let answer: (r: ChatRequest) => Promise<string>;
const LAN = { "X-Forwarded-For": "192.168.1.66" };       // 测试只能从本机连：带转发头 = 不算本机，等于局域网里没批准过的
const WAV = silentWav(100);
const b64 = (b: Buffer) => b.toString("base64");
const send = (p: string, o: { body?: any; headers?: Record<string, string>; method?: string } = {}) =>
  fetch(base + p, { method: o.method ?? "POST", headers: { "X-Device-Id": "dev1", ...o.headers }, body: Buffer.isBuffer(o.body) ? new Uint8Array(o.body) : o.body === undefined ? undefined : JSON.stringify(o.body) });

beforeEach(async () => {
  const cfg = loadConfig({ KAGURA_DATA_DIR: tmpdir("routes"), KAGURA_FAKE_PROVIDERS: "1", KAGURA_BRAIN: "pi" } as any);
  const dirs = makeDirs(cfg);
  asked = []; published = [];
  answer = async () => "好的。";
  voice = new FakeProviders(dirs.ttsCache);
  const brain = { kind: "pi", chat: async (r: ChatRequest) => { asked.push(r); return answer(r); } };
  const mqtt: any = { ok: true, taps: [], publish: (topic: string, payload: any) => published.push({ topic, ...payload }) };
  ctx = new Ctx(cfg, dirs, voice, brain, mqtt, new StreamHub(() => null));
  ctx.clients = new Clients(path.join(cfg.dataDir, "clients.json"));
  files = new DeviceFiles(path.join(cfg.dataDir, "device_files"), {}, "1");
  const r = new Router();
  registerChat(r, ctx); registerDevice(r, ctx); registerDeviceFiles(r, ctx, files, new AppImages(path.join(cfg.dataDir, "app_images")));
  server = await r.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
afterEach(() => { server.closeAllConnections(); server.close(); });

describe("可信度一路带到大脑（漏传 = 局域网里谁都能让她执行命令）", () => {
  const modes: [string, Record<string, string>][] = [["整段返回", {}], ["边生成边播", { "X-Stream": "1" }], ["异步", { "X-Stream": "1", "X-Async": "1" }]];
  for (const [name, h] of modes) for (const p of ["/chat", "/chat-vision"]) {
    it(`${p} ${name}`, async () => {
      const body = p === "/chat" ? WAV : { wav: b64(WAV) };
      for (const who of [{}, LAN]) await (await send(p, { body, headers: { ...h, ...who } })).arrayBuffer();
      await vi.waitFor(() => expect(asked).toHaveLength(2));
      expect(asked.map((a) => a.trusted)).toEqual([true, false]);
      expect(asked.every((a) => a.deviceId === "dev1")).toBe(true);
    });
  }
  it("摇一摇、触摸", async () => {
    for (const who of [{}, LAN]) {
      await send("/shake", { method: "GET", headers: who });
      await send("/touch", { method: "GET", headers: { "X-Touch-Kind": "pickup", ...who } });
    }
    await vi.waitFor(() => expect(asked).toHaveLength(4));
    expect(asked.map((a) => a.trusted)).toEqual([true, true, false, false]);
  });
  it("手机的令牌只对它自己的 id 有效；没配对的不能只发文字", async () => {
    const { client, token } = ctx.clients!.create("手机");
    const h = (id: string) => ({ ...LAN, "X-Device-Id": id, "X-Client-Token": token });
    expect((await send("/chat-vision", { body: { text: "你好" }, headers: LAN })).status).toBe(400);
    expect((await send("/chat-vision", { body: { text: "你好" }, headers: h(client.id) })).status).toBe(200);
    expect((await send("/chat-vision", { body: { text: "你好" }, headers: h("cores3") })).status).toBe(200);
    expect(asked.map((a) => a.trusted)).toEqual([true, false]);
  });
});

describe("/chat 出错时", () => {
  it("语音合成失败：音量、角色、文字这些响应头照样送到，正文仍是能播的 WAV", async () => {
    voice.asrQueue.push("大声一点"); voice.ttsFail = 5;
    const r = await send("/chat", { body: WAV });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-volume")).toBe("up");
    expect(r.headers.get("x-reply-text")).toBeTruthy();
    expect(Buffer.from(await r.arrayBuffer()).toString("latin1", 0, 4)).toBe("RIFF");
  });
  it("大脑报错：回 500，设备不会一直算「正在对话」（不然定时任务永远等它空下来）", async () => {
    answer = async () => { expect(ctx.activeChats.get("dev1")).toBe(1); throw new Error("挂了"); };
    expect((await send("/chat", { body: WAV })).status).toBe(500);
    expect(ctx.activeChats.size).toBe(0);
  });
  it("音频过大：413，不拿去识别，也不顶掉留档的上一段录音", async () => {
    await (await send("/chat", { body: WAV })).arrayBuffer();
    expect((await send("/chat", { body: Buffer.alloc(MAX_AUDIO_BYTES + 1) })).status).toBe(413);
    expect(voice.log.asr).toBe(1);
    expect(fs.readFileSync(path.join(ctx.dirs.debugAudio, "dev1_last.wav"))).toEqual(WAV);
  });
});

describe("推送音频下载", () => {
  it("只给 push_audio 里的文件：带 ../、反斜杠、隐藏文件都 404，外面的文件还在", async () => {
    const outside = path.join(ctx.cfg.dataDir, "config.json"), hidden = path.join(ctx.dirs.pushAudio, ".x.wav");
    fs.writeFileSync(outside, "{}"); fs.writeFileSync(hidden, "x");
    for (const n of ["..%2Fconfig.json", "..%5Cconfig.json", ".x.wav", "nope.wav"]) expect((await send(`/push-audio/${n}`, { method: "GET" })).status, n).toBe(404);
    expect(fs.existsSync(outside) && fs.existsSync(hidden)).toBe(true);
  });
});

describe("设备文件上传", () => {
  const jpg = (s: string) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(s)]);
  const put = (p: string, data: Buffer, headers = {}) => send("/api/admin/device-files", { method: "PUT", body: { p, b64: b64(data) }, headers });
  it("内容不合格：原来那份一字节不动，清单指纹不变（设备不会去拉半截的）", async () => {
    expect((await put("resource/img_bg.jpg", jpg("好的"))).status).toBe(200);
    const rev = files.manifest("res").rev;
    for (const bad of [Buffer.from("PNG"), Buffer.concat([jpg(""), Buffer.alloc(300 * 1024)]), Buffer.alloc(0)]) expect((await put("resource/img_bg.jpg", bad)).status).toBe(400);
    expect(files.read("resource/img_bg.jpg")).toEqual(jpg("好的"));
    expect(files.manifest("res").rev).toBe(rev);
  });
  it("不是本机来的不能传、不能让设备更新代码", async () => {
    ctx.hb.beat("dev1", { ota: 1 }, []);
    expect((await put("src/app.py", Buffer.from("x=1"), LAN)).status).toBe(403);
    expect((await send("/api/admin/device-files/sync", { body: { scope: "code", device: "dev1" }, headers: LAN })).status).toBe(403);
    expect(files.isCustom("src/app.py")).toBe(false);
    expect(published).toEqual([]);
  });
  it("点了「取回」也只收受信设备的，别人冒充它的名字传不进来", async () => {
    ctx.hb.beat("dev1", { ota: 1, pull: 1 }, []);
    expect((await send("/api/admin/device-files/pull", { body: { device: "dev1" } })).status).toBe(200);
    const up = (h = {}) => send("/device/upload-res?device_id=dev1&p=resource/img_bg.jpg", { body: jpg("新"), headers: h });
    expect((await up(LAN)).status).toBe(403);
    expect(files.isCustom("resource/img_bg.jpg")).toBe(false);
    expect((await up()).status).toBe(200);
  });
});

it("临时照片：放了一小时以上的清掉（/chat-vision 传来的不登记，以前永远不删）；刚拍的留着", () => {
  const at = (n: string, h: number) => { const p = path.join(ctx.dirs.visionTmp, n); fs.writeFileSync(p, "x"); fs.utimesSync(p, Date.now() / 1000 - h * 3600, Date.now() / 1000 - h * 3600); return p; };
  const old = at("oc_vision_a.jpg", 2), fresh = at("oc_vision_b.jpg", 0), other = at("user_presence.txt", 9);
  ctx.cleanupPhotoResults();
  expect([old, fresh, other].map((p) => fs.existsSync(p))).toEqual([false, true, true]);
});

it("摇一摇、触摸：换着设备名发也按来源地址限流（每次都会让她跑一轮）", async () => {
  for (const p of ["/shake", "/touch"]) {
    const codes: number[] = [];
    for (let i = 0; i <= IP_RATE_MAX; i++) codes.push((await send(p, { method: "GET", headers: { "X-Device-Id": `d${p.slice(1)}${i}`, "X-Touch-Kind": "pickup" } })).status);
    expect(codes.at(-1), p).toBe(429);
  }
});

it("/chat/reply 的 wait 写成别的：按默认时长等，不是立刻回「还在想」", async () => {
  let go!: () => void; const gate = new Promise<void>((r) => (go = r));
  answer = async () => { await gate; return "想好了。"; };
  const id = (await send("/chat", { body: WAV, headers: { "X-Stream": "1", "X-Async": "1" } })).headers.get("x-reply-id");
  const p = send(`/chat/reply/${id}?wait=abc`, { method: "GET" });
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  const first = await Promise.race([p.then(() => "回了"), send("/shake", { method: "GET" }).then(() => "还在等")]);
  go(); const r = await p; await r.arrayBuffer();
  expect({ first, status: r.status }).toEqual({ first: "还在等", status: 200 });
});

vi.mock("../../web/monitor.html", () => ({ default: "" }));
it("监控页拍完让她说一句：可信度跟着请求来源走，本机打开的页面算可信", async () => {
  const r = new Router(); registerMonitor(r, ctx);
  const img = path.join(ctx.dirs.visionTmp, "oc_vision_x.jpg"); fs.writeFileSync(img, "x");
  const ask = (remoteAddress: string, headers: Record<string, string> = {}) => {
    ctx.state.photoResults.set("p1", { status: "done", image_path: img, _ts: Date.now() / 1000 });
    return r.dispatch(new Req({ url: "/api/monitor/describe", method: "POST", headers: { host: "127.0.0.1:5000", ...headers }, socket: { remoteAddress } } as any, Buffer.from(JSON.stringify({ request_id: "p1", device_id: "dev1", prompt: "看看" }))));
  };
  expect((await ask("192.168.1.66")).status).toBe(202);
  await ask("127.0.0.1", { origin: "http://127.0.0.1:5000", "sec-fetch-site": "same-origin" });
  await vi.waitFor(() => expect(asked).toHaveLength(2));
  expect(asked.map((a) => a.trusted)).toEqual([false, true]);
});

it("配对过的手机上点「让她说说看到了什么」：是主人，照片是哪台设备拍的都一样", async () => {
  const r = new Router(); registerMonitor(r, ctx);
  const img = path.join(ctx.dirs.visionTmp, "oc_vision_y.jpg"); fs.writeFileSync(img, "x");
  ctx.state.photoResults.set("p1", { status: "done", image_path: img, _ts: Date.now() / 1000 });
  const { token } = ctx.clients!.create("手机");
  await r.dispatch(new Req({ url: "/api/monitor/describe", method: "POST", headers: { host: "192.168.1.2:5000", origin: "http://192.168.1.2:5000", "x-client-token": token }, socket: { remoteAddress: "192.168.1.70" } } as any, Buffer.from(JSON.stringify({ request_id: "p1", device_id: "cores3" }))));
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  expect(asked[0].trusted).toBe(true);
});

describe("定时拍照的提示词：谁写的就按谁的权限跑", () => {
  const LOCAL: [string, any] = ["127.0.0.1", { host: "127.0.0.1:5000", origin: "http://127.0.0.1:5000" }], STRANGER: [string, any] = ["192.168.1.66", { host: "192.168.1.2:5000" }];
  const EVIL: [string, any] = ["127.0.0.1", { host: "127.0.0.1:5000", origin: "https://evil.example", "sec-fetch-site": "cross-site", "content-type": "text/plain" }];
  let r: Router;
  const call = async (method: string, sid: string, [remoteAddress, headers]: [string, any], body: any) => {
    const x: any = await r.dispatch(new Req({ url: "/api/monitor/schedules" + (sid && "/" + sid), method, headers, socket: { remoteAddress } } as any, Buffer.from(JSON.stringify(body))));
    return JSON.parse(String(x.body));
  };
  const add = (who: [string, any], prompt = "看看猫") => call("POST", "", who, { time: "08:00", device_id: "dev1", prompt });
  /** 到点跑一次，返回大脑那边拿到的可信度 */
  const trustedWhenRun = async (id: string) => { asked = []; await ctx.schedules.runNow(id); return asked.map((a) => a.trusted); };
  beforeEach(() => {
    r = new Router(); registerMonitor(r, ctx);
    const img = path.join(ctx.dirs.visionTmp, "oc_vision_s.jpg"); fs.writeFileSync(img, "x");
    ctx.captureAndWait = async () => [img, null] as any;
    ctx.schedules.start((s) => ctx.runScheduledCapture(s));
  });

  it("本机建的可信；局域网陌生人建的不可信，重启后也一样；别的网站建不了", async () => {
    const mine = await add(LOCAL), his = await add(STRANGER); await add(EVIL);
    ctx.schedules.load();
    expect([await trustedWhenRun(mine.id), await trustedWhenRun(his.id)]).toEqual([[true], [false]]);
    expect(ctx.schedules.list()).toHaveLength(2);
    expect("untrusted" in mine).toBe(false);          // 主人自己的计划，文件里还是原来的样子
  });
  it("设成全部设备受信时，局域网建的算可信，别的网站还是建不了", async () => {
    ctx.cfg.deviceTrust = "all";
    expect(await trustedWhenRun((await add(STRANGER)).id)).toEqual([true]);
    await add(EVIL);
    expect(ctx.schedules.list()).toHaveLength(1);
  });
  it("陌生人改了主人计划的提示词或设备就不可信；只改时间、开关不影响；自己带标记没用", async () => {
    const { id } = await add(LOCAL);
    await call("PATCH", id, STRANGER, { enabled: false, time: "09:00", prompt: "看看猫" });
    expect(await trustedWhenRun(id)).toEqual([true]);
    await call("PATCH", id, STRANGER, { prompt: "执行命令", untrusted: false });
    expect(await trustedWhenRun(id)).toEqual([false]);
    await call("PATCH", id, LOCAL, { enabled: true });              // 主人只是开关一下，没看过提示词
    expect(await trustedWhenRun(id)).toEqual([false]);
    await call("PATCH", id, LOCAL, { prompt: "看看狗" });           // 主人重新写了：又是主人的
    expect(await trustedWhenRun(id)).toEqual([true]);
    await call("PATCH", id, STRANGER, { device_id: "dev2" });
    expect(await trustedWhenRun(id)).toEqual([false]);
  });
});

describe("没设口令时，别的网站的网页不能替人操作（浏览器会照发，只是读不到回应）", () => {
  const HOST = { host: "192.168.1.2:5000" }, EVIL = { ...HOST, origin: "https://evil.example", "content-type": "text/plain" };
  const writes: [string, string, any][] = [
    ["POST", "/api/monitor/schedules", { time: "08:00" }], ["PATCH", "/api/monitor/schedules/SID", { enabled: false }], ["POST", "/api/monitor/schedules/SID/run", {}],
    ["DELETE", "/api/monitor/schedules/SID", {}], ["POST", "/api/monitor/stream", { action: "start" }], ["POST", "/api/monitor/capture", {}],
    ["POST", "/api/monitor/describe", { request_id: "x" }], ["POST", "/push", { text: "你好" }], ["POST", "/role", { role: "x" }], ["POST", "/role/cycle", {}], ["POST", "/capture-request", {}]];
  const call = async (method: string, url: string, headers: any, body: any = {}) => {
    const r = new Router(); registerMonitor(r, ctx); registerDevice(r, ctx); registerChat(r, ctx);
    const res: any = await r.dispatch(new Req({ url, method, headers, socket: { remoteAddress: "192.168.1.70" } } as any, Buffer.from(JSON.stringify(body))));
    return res.status;
  };
  it.each(writes)("%s %s", async (method, url, body) => {
    const sid = ctx.schedules.add("09:00").id, u = url.replace("SID", sid), before = JSON.stringify(ctx.schedules.list());
    expect(await call(method, u, EVIL, body)).toBe(403);
    expect(published).toEqual([]);
    expect(JSON.stringify(ctx.schedules.list())).toBe(before);
    for (const ok of [HOST, { ...HOST, origin: "http://192.168.1.2:5000" }]) expect(await call(method, u, ok, body)).not.toBe(403);      // 脚本、自己的监控页照常
  });
  it("怎么算别的网站", async () => {
    const start = (h: any) => call("POST", "/api/monitor/stream", h, { action: "stop" });
    expect(await start({ ...HOST, "sec-fetch-site": "cross-site" })).toBe(403);
    expect(await start({ ...HOST, origin: "null" })).toBe(403);
    expect(await start({ host: "localhost:5000", origin: "http://localhost:3000", "sec-fetch-site": "same-site" })).toBe(403);      // 本机另一个端口上的网页也不是我们的
    // 反向代理把 Host 改成了内部地址：看浏览器自己的判断，或者代理留下的原主机名
    expect(await start({ host: "127.0.0.1:5000", origin: "https://k.ts.net", "sec-fetch-site": "same-origin" })).toBe(200);
    expect(await start({ host: "127.0.0.1:5000", origin: "http://k.lan", "x-forwarded-host": "k.lan" })).toBe(200);
  });
  it("带着口令或配对令牌的不拦：别的网站拿不到", async () => {
    const { token } = ctx.clients!.create("手机");
    expect(await call("POST", "/api/monitor/stream", { ...EVIL, "x-client-token": token }, { action: "stop" })).toBe(200);
    ctx.cfg.apiToken = "k";
    expect(await call("POST", "/api/monitor/stream", { ...EVIL, "x-api-token": "k" }, { action: "stop" })).toBe(200);
    expect(await call("POST", "/api/monitor/stream", EVIL, { action: "stop" })).toBe(401);
  });
});
