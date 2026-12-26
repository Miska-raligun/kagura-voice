// 按需走代理（util/proxy.ts 的 NetRouter）：本机直连、名单、按地区拒绝的走代理、其它试直连；代理挂了先全部直连、恢复了切回
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import net from "node:net";
import { fetch as undiciFetch } from "undici";
import { NetRouter, isLocalHost, normHost, probeProxy, applyProxy, activeProxy, proxyStatus, ROUTE_TTL_MS, type ProxyEvent, onProxyEvent } from "../src/util/proxy.ts";
import { errorClass } from "../src/agent/health.ts";
import { parseToolsConfig } from "../src/config.ts";

let target: http.Server, proxy: http.Server, base = "", proxyUrl = "", tunnels = 0;

beforeAll(async () => {
  target = http.createServer((_req, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.end("hello"); });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(target.address() as any).port}`;
  // 认 CONNECT 的最简代理：数一下有几条隧道
  proxy = http.createServer((_req, res) => { res.writeHead(400); res.end(); });
  proxy.on("connect", (req, sock, head) => {
    tunnels++;
    const [h, p] = String(req.url).split(":");
    const up = net.connect(Number(p), h, () => { sock.write("HTTP/1.1 200 Connection Established\r\n\r\n"); up.write(head); up.pipe(sock); sock.pipe(up); });
    up.on("error", () => sock.destroy());
    sock.on("error", () => up.destroy());
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  proxyUrl = `http://127.0.0.1:${(proxy.address() as any).port}`;
});
afterAll(() => { target.close(); proxy.close(); });

const mk = (o: ConstructorParameters<typeof NetRouter>[1] = {}) => new NetRouter("http://127.0.0.1:7890", { health: false, ...o });
const U = (s: string) => new URL(s);

describe("这个地址怎么走", () => {
  it("本机 / 局域网 / Tailscale 直连；名单；OpenAI 这类按地区拒绝的走代理；其它先试直连", () => {
    const r = mk({ proxyHosts: ["*.example.org"], directHosts: ["api.deepseek.com"] });
    for (const h of ["http://localhost:5000", "http://127.0.0.1", "http://192.168.1.5", "http://10.0.0.2", "http://100.100.1.2", "http://nas", "https://pc.tail1234.ts.net", "http://[::1]:5000"]) {
      expect(r.decide(U(h))).toBe("direct");
    }
    expect(r.decide(U("https://api.deepseek.com/v1"))).toBe("direct");
    expect(r.decide(U("https://api.example.org"))).toBe("proxy");
    expect(r.decide(U("https://api.openai.com/v1"))).toBe("proxy");
    expect(r.decide(U("https://generativelanguage.googleapis.com"))).toBe("proxy");
    expect(r.decide(U("https://api.minimaxi.com"))).toBe("probe");
    expect(mk({ mode: "all" }).decide(U("https://api.minimaxi.com"))).toBe("proxy");
    expect(mk({ mode: "all", directHosts: ["minimaxi.com"] }).decide(U("https://api.minimaxi.com"))).toBe("direct");
  });

  it("试直连：通了就直连、不通就走代理，记 30 分钟；同一主机同时只试一次", async () => {
    let t = 1_000_000, n = 0;
    const r = mk({ now: () => t, probe: async (host) => { n++; return host.includes("blocked") ? "ETIMEDOUT" : ""; } });
    expect(await Promise.all([r.proxyFor(U("https://open.feishu.cn/x")), r.proxyFor(U("https://open.feishu.cn/y"))])).toEqual(["", ""]);
    expect(n).toBe(1);
    expect(await r.proxyFor(U("https://blocked.example.com"))).toBe("http://127.0.0.1:7890");
    expect(r.decide(U("https://open.feishu.cn"))).toBe("direct");
    expect(r.decide(U("https://blocked.example.com"))).toBe("proxy");
    expect(r.status().routes.map((x) => [x.host, x.via])).toEqual(expect.arrayContaining([["open.feishu.cn:443", "direct"], ["blocked.example.com:443", "proxy"]]));
    t += ROUTE_TTL_MS + 1;
    expect(r.decide(U("https://open.feishu.cn"))).toBe("probe");
    r.forget();
    expect(r.status().routes).toEqual([]);
  });

  it("代理挂了（连着两次看不行）：先全部直连、发 down；好了切回、发 up", async () => {
    const ev: ProxyEvent[] = [];
    let bad = "代理端口连不上（代理软件没开？）", t = 0;
    const r = mk({ now: () => t, probeProxy: async () => bad, onEvent: (e) => ev.push(e) });
    await r.check();
    expect(r.status().down).toBeNull();                 // 一次不算
    await r.check();
    expect(r.status().down?.why).toContain("连不上");
    expect(r.decide(U("https://api.openai.com"))).toBe("direct");
    expect(await r.proxyFor(U("https://api.openai.com"))).toBe("");
    bad = ""; t = 5 * 60_000;
    await r.check();
    expect(r.status().down).toBeNull();
    expect(r.decide(U("https://api.openai.com"))).toBe("proxy");
    expect(ev.map((e) => e.kind)).toEqual(["down", "up"]);
    expect(ev[1].downSecs).toBe(300);
  });
});

describe("真的发请求", () => {
  it("名单里的走代理（经 CONNECT 隧道），试得通的直连；代理挂了照样直连拿得到", async () => {
    let bad = "";
    const viaProxy = new NetRouter(proxyUrl, { health: false, isLocal: () => false, proxyHosts: ["127.0.0.1"], probeProxy: async () => bad });
    const n0 = tunnels;
    expect(await (await undiciFetch(base, { dispatcher: viaProxy })).text()).toBe("hello");
    expect(tunnels).toBe(n0 + 1);
    // 按需：本地测试服务器直连试得通 → 不经代理
    const auto = new NetRouter(proxyUrl, { health: false, isLocal: () => false });
    expect(await (await undiciFetch(base, { dispatcher: auto })).text()).toBe("hello");
    expect(tunnels).toBe(n0 + 1);
    expect(auto.status().routes[0]).toMatchObject({ via: "direct" });
    // 代理挂了：先全部直连
    bad = "代理端口连不上";
    await viaProxy.check(); await viaProxy.check();
    expect(await (await undiciFetch(base, { dispatcher: viaProxy })).text()).toBe("hello");
    expect(tunnels).toBe(n0 + 1);
    await Promise.all([viaProxy.close(), auto.close()]);
  });

  it("probeProxy：端口不通说清楚；通了、还没有走过代理的主机就算好的", async () => {
    const s = net.createServer(); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const port = (s.address() as any).port;
    await new Promise<void>((r) => s.close(() => r()));
    expect(await probeProxy(`http://127.0.0.1:${port}`, null)).toContain("连不上");
    expect(await probeProxy(proxyUrl, null)).toBe("");
  });
});

describe("全局生效 / 配置", () => {
  it("applyProxy：配了就装上路由器、能看状态；清空就恢复直连", () => {
    expect(applyProxy({ proxy: proxyUrl, proxyMode: "auto", proxyHosts: ["a.com"] }, {})).toBe(proxyUrl);
    expect(activeProxy()).toBe(proxyUrl);
    expect(proxyStatus()).toMatchObject({ proxy: proxyUrl, mode: "auto", down: null });
    expect(applyProxy("", {})).toBe("");
    expect(proxyStatus()).toBeNull();
  });
  it("配置：默认按需；名单可以写成一串；「Connection error.」算网络", () => {
    const w = parseToolsConfig({ web: { proxy: "http://127.0.0.1:7890", proxy_hosts: "a.com, *.b.com\nc.com", direct_hosts: ["d.com"] } }).web;
    expect(w.proxyMode).toBe("auto");
    expect(w.proxyHosts).toEqual(["a.com", "*.b.com", "c.com"]);
    expect(w.directHosts).toEqual(["d.com"]);
    expect(parseToolsConfig({ web: { proxy_mode: "all" } }).web.proxyMode).toBe("all");
    expect(normHost("https://*.Example.com:443/v1")).toBe("example.com");
    expect(isLocalHost("172.20.1.1")).toBe(true);
    expect(isLocalHost("172.40.1.1")).toBe(false);
    expect(errorClass("Connection error.")).toBe("网络");
  });
});

it("Node 自带的 fetch（模型 SDK 用的）也经路由器：名单里的走隧道，先试直连的那条（异步再发）也拿得到", async () => {
  const { setGlobalDispatcher, getGlobalDispatcher, Agent } = await import("undici");
  const prev = getGlobalDispatcher();
  const r = new NetRouter(proxyUrl, { health: false, isLocal: () => false, proxyHosts: ["127.0.0.1"] });
  setGlobalDispatcher(r);
  try {
    const n0 = tunnels;
    expect(await (await globalThis.fetch(base)).text()).toBe("hello");
    expect(tunnels).toBe(n0 + 1);
    const auto = new NetRouter(proxyUrl, { health: false, isLocal: () => false, probe: async () => { await new Promise((s) => setTimeout(s, 30)); return ""; } });
    setGlobalDispatcher(auto);
    expect(await (await globalThis.fetch(base + "/x")).text()).toBe("hello");
    expect(tunnels).toBe(n0 + 1);
    await auto.close();
  } finally { setGlobalDispatcher(prev ?? new Agent()); await r.close(); }
});

describe("看代理好坏时，别被某一个网站骗了", () => {
  const go = async (r: NetRouter, u: string, n = 2) => { r.decide(U(u)); await r.proxyFor(U(u)); for (let i = 0; i < n; i++) await r.check(); };
  it("最近走代理的那个站自己挂了，别的站经代理能通：代理是好的；真挂了之后，恢复也不等那个站", async () => {
    let all = false;
    const r = mk({ probeProxy: async (_p, t) => (all || t?.host === "dead.example.com" ? "回了 502" : ""), proxyHosts: ["dead.example.com"] });
    await go(r, "https://dead.example.com");
    expect(r.status().down).toBeNull();
    all = true; await r.check(); await r.check();
    expect(r.status().down).not.toBeNull();
    all = false; await r.check();
    expect(r.status().down).toBeNull();
  });
  it("最近走代理的是 http:// 的站：不拿 80 端口去握 TLS", async () => {
    const r = mk({ probeProxy: async (_p, t) => (t?.port === 80 ? "握手失败" : ""), proxyHosts: ["plain.example.com"] });
    await go(r, "http://plain.example.com");
    expect(r.status().down).toBeNull();
  });
});

it("代理地址漏了 http:// 自动补上；认不出来的按直连、报一条，不抛错（抛错 = 存进配置后服务端起不来）", () => {
  const ev: ProxyEvent[] = []; onProxyEvent((e) => ev.push(e));
  try {
    for (const p of ["127.0.0.1:7890", "localhost:7890"]) { expect(applyProxy({ proxy: p }, {})).toBe(`http://${p}`); expect(ev).toEqual([]); }
    for (const p of ["http://", "ftp://x:1", "就用 7890"]) { ev.length = 0; expect(applyProxy({ proxy: p }, {}), p).toBe(""); expect(proxyStatus()).toBeNull(); expect(ev, p).toHaveLength(1); }
  } finally { applyProxy("", {}); onProxyEvent(() => {}); }
});
