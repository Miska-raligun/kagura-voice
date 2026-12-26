// 网络代理：Node 自带的 fetch 不认系统代理和 HTTPS_PROXY 环境变量。配了代理（设置 → 工具，或环境变量）
// 就把全局 dispatcher 换成下面的 NetRouter：联网搜索、读网页、调模型、语音服务都经它决定走代理还是直连。
//
// 按需走代理（2026-12，主人「代理断了 agent 全挂、管理端也打不开；能不能仅在需要的时候才用代理？」）：
// 以前配了代理就全部走代理——连国内的模型、百度语音也绕一圈，代理一挂（Clash 退出 / 节点失效）全部 5 分钟超时、一起失败。
// 现在每个主机分开定（mode = auto，默认）：
//   本机 / 局域网 / Tailscale 地址               → 直连
//   「总是直连」名单                                → 直连
//   「总是走代理」名单、REGION_BLOCKED（直连连得上但服务方按地区拒绝：OpenAI / Anthropic / Gemini…）→ 走代理
//   其它主机：第一次用到时试一下直连（TCP + TLS 握手，4 秒），连得上就直连、连不上就走代理，记 ROUTE_TTL_MS
// mode = all：除了本机地址和「总是直连」，全走代理（以前的做法）。
// 代理挂了自动直连：每 20 秒看一眼代理（端口通不通；通的话经它连一下最近走代理的那个主机），连着两次不行就先全部直连，
// 恢复了自动切回（日志 ⚠️ / ✅，health「代理」）。经代理的请求等响应头最多 PROXY_HEADERS_MS，不再干等 5 分钟。
import net from "node:net";
import tls from "node:tls";
import { Agent, Dispatcher, ProxyAgent, setGlobalDispatcher, fetch as undiciFetch } from "undici";

export type ProxyMode = "auto" | "all";
export interface ProxyConfig {
  proxy: string;
  /** auto = 按需（默认）；all = 全部走代理 */
  proxyMode?: ProxyMode;
  /** 总是走代理的主机（后缀匹配：example.com 也管 api.example.com） */
  proxyHosts?: string[];
  /** 总是直连的主机 */
  directHosts?: string[];
}

/** 直连连得上、但服务方按地区拒绝的（连得上 ≠ 能用，试直连判断不出来），按需模式下一律走代理 */
export const REGION_BLOCKED = [
  "openai.com", "chatgpt.com", "anthropic.com", "claude.ai", "googleapis.com", "google.com", "gstatic.com", "googleusercontent.com",
  "x.ai", "groq.com", "mistral.ai", "cohere.com", "cohere.ai", "openrouter.ai", "perplexity.ai", "together.xyz", "fireworks.ai", "deepinfra.com",
];
/** 试过直连 / 代理的结果记多久 */
export const ROUTE_TTL_MS = 30 * 60_000;
/** 试直连最多等多久（TCP + TLS 握手） */
export const PROBE_DIRECT_MS = 4_000;
/** 经代理的请求等响应头最多多久（Node 默认 5 分钟：代理收了连接却不回话时，每个请求都干等 5 分钟） */
export const PROXY_HEADERS_MS = 120_000;
/** 看代理的间隔：最近有请求走代理 / 代理挂着时 */
export const HEALTH_EVERY_MS = 20_000;
/** 一阵子没请求走代理时，看得慢一点 */
export const HEALTH_IDLE_MS = 120_000;

/** 最近走代理的那个站经代理连不上时，再拿它对一下：它也不通才算代理挂了 */
const PROXY_REF = { host: "www.gstatic.com", port: 443 };

export interface RouteInfo { host: string; via: "direct" | "proxy"; why: string; at: number }
export interface ProxyStatus {
  proxy: string; mode: ProxyMode;
  /** 代理挂了：先全部直连 */
  down: { since: number; why: string } | null;
  routes: RouteInfo[];
}
export type ProxyEvent = { kind: "down" | "up"; why: string; proxy: string; downSecs?: number };

const PRIVATE_V4 = /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|0\.)/;
/** 本机 / 局域网 / Tailscale（100.64/10、*.ts.net）/ 不带点的主机名：一律直连 */
export function isLocalHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".ts.net") || h.endsWith(".internal")) return true;
  if (net.isIPv4(h)) return PRIVATE_V4.test(h);
  if (net.isIPv6(h)) return h === "::1" || /^(fe[89ab]|fc|fd)/.test(h) || h.startsWith("::ffff:") && isLocalHost(h.slice(7));
  return !h.includes(".");
}

/** 「example.com」「*.example.com」「.example.com」「https://example.com:443/x」都规整成 example.com */
export function normHost(s: string): string {
  let h = String(s ?? "").trim().toLowerCase();
  h = h.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "");
  if (!h.startsWith("[")) h = h.replace(/:\d+$/, "");
  return h.replace(/^\*?\./, "").replace(/\.$/, "");
}
export const hostIn = (host: string, list: string[]) => list.some((d) => d && (host === d || host.endsWith("." + d)));

type Probe = (host: string, port: number, secure: boolean) => Promise<string>;

/** 试直连：TCP 连上（https 再做完 TLS 握手）= ""，否则返回原因。DNS 被污染、SNI 被重置、超时都算连不上 */
export const probeDirect: Probe = (host, port, secure) => new Promise((resolve) => {
  let done = false;
  const finish = (why: string) => { if (done) return; done = true; clearTimeout(t); try { sock.destroy(); } catch { /* 已关 */ } resolve(why); };
  const t = setTimeout(() => finish(`${PROBE_DIRECT_MS / 1000} 秒没连上`), PROBE_DIRECT_MS);
  const sock: net.Socket = secure
    ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, ALPNProtocols: ["http/1.1"] }, () => finish(""))
    : net.connect({ host, port }, () => finish(""));
  sock.on("error", (e: any) => finish(e?.code || e?.message || "连接出错"));
});

/**
 * 看代理还能不能用：端口连得上；给了 target（最近走代理的主机）就再经它 CONNECT 过去、做完 TLS 握手——
 * Clash 进程还在、节点挂了的时候，端口照样通，只有真连一下才看得出来。返回 "" = 好的，否则是原因
 */
export function probeProxy(proxyUrl: string, target: { host: string; port: number } | null, ms = 6_000): Promise<string> {
  return new Promise((resolve) => {
    let u: URL;
    try { u = new URL(proxyUrl); } catch { resolve("代理地址写得不对"); return; }
    const port = Number(u.port) || (u.protocol === "https:" ? 443 : u.protocol.startsWith("socks") ? 1080 : 80);
    let done = false;
    const sock = net.connect({ host: u.hostname, port });
    const finish = (why: string) => { if (done) return; done = true; clearTimeout(t); try { sock.destroy(); } catch { /* 已关 */ } resolve(why); };
    const t = setTimeout(() => finish(target ? `经代理连 ${target.host} ${ms / 1000} 秒没连上` : `${ms / 1000} 秒没连上代理`), ms);
    sock.on("error", (e: any) => finish(e?.code === "ECONNREFUSED" ? "代理端口连不上（代理软件没开？）" : e?.code || e?.message || "连接出错"));
    sock.on("connect", () => {
      // socks 代理、或者还没有走过代理的主机：端口通就算好的
      if (!target || !u.protocol.startsWith("http")) { finish(""); return; }
      const auth = u.username ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64")}\r\n` : "";
      sock.write(`CONNECT ${target.host}:${target.port} HTTP/1.1\r\nHost: ${target.host}:${target.port}\r\n${auth}\r\n`);
      let head = "";
      const onData = (b: Buffer) => {
        head += b.toString("latin1");
        if (!head.includes("\r\n\r\n")) return;
        sock.off("data", onData);
        const code = Number(head.split(" ")[1]);
        if (code !== 200) { finish(`代理连 ${target.host} 回了 ${code || "看不懂的话"}`); return; }
        const s = tls.connect({ socket: sock, servername: net.isIP(target.host) ? undefined : target.host, rejectUnauthorized: false }, () => { s.destroy(); finish(""); });
        s.on("error", (e: any) => finish(`经代理连 ${target.host} 握手失败：${e?.code || e?.message}`));
      };
      sock.on("data", onData);
    });
  });
}

/**
 * 全局 dispatcher：按主机决定走代理还是直连（见文件头）。Node 自带的 fetch、undici 的 fetch 都经它
 */
export class NetRouter extends Dispatcher {
  private direct = new Agent();
  private proxied: ProxyAgent;
  private routes = new Map<string, RouteInfo>();
  private probing = new Map<string, Promise<RouteInfo>>();
  private down: { since: number; why: string } | null = null;
  private fails = 0;
  private lastProxied: { host: string; port: number; at: number } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private checking = false;
  readonly mode: ProxyMode;
  private proxyHosts: string[];
  private directHosts: string[];

  constructor(readonly proxy: string, o: { mode?: ProxyMode; proxyHosts?: string[]; directHosts?: string[]; probe?: Probe;
    probeProxy?: typeof probeProxy; now?: () => number; onEvent?: (e: ProxyEvent) => void; health?: boolean; isLocal?: (h: string) => boolean } = {}) {
    super();
    this.mode = o.mode === "all" ? "all" : "auto";
    this.proxyHosts = (o.proxyHosts ?? []).map(normHost).filter(Boolean);
    this.directHosts = (o.directHosts ?? []).map(normHost).filter(Boolean);
    this.probe = o.probe ?? probeDirect;
    this.probeP = o.probeProxy ?? probeProxy;
    this.now = o.now ?? Date.now;
    this.onEvent = o.onEvent ?? (() => {});
    this.local = o.isLocal ?? isLocalHost;
    this.proxied = new ProxyAgent({ uri: proxy, headersTimeout: PROXY_HEADERS_MS });
    if (o.health !== false) this.schedule(HEALTH_EVERY_MS);
  }
  private probe: Probe;
  private probeP: typeof probeProxy;
  private now: () => number;
  private onEvent: (e: ProxyEvent) => void;
  private local: (h: string) => boolean;

  /** 这个地址该怎么走：direct / proxy；还没试过直连的是 probe */
  decide(u: URL): "direct" | "proxy" | "probe" {
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (this.local(host) || hostIn(host, this.directHosts)) return "direct";
    const viaProxy = hostIn(host, this.proxyHosts) || this.mode === "all" || hostIn(host, REGION_BLOCKED);
    if (viaProxy) return this.down ? "direct" : "proxy";
    const r = this.routes.get(this.key(u));
    if (r && this.now() - r.at < ROUTE_TTL_MS) return r.via === "proxy" && this.down ? "direct" : r.via;
    return "probe";
  }

  /** 给不走 dispatcher 的下载（util/nodefetch）用：这个地址要不要走代理，要的话返回代理地址 */
  async proxyFor(u: URL): Promise<string> {
    let d = this.decide(u);
    if (d === "probe") d = (await this.learn(u)).via === "proxy" && !this.down ? "proxy" : "direct";
    if (d === "proxy") this.noteProxied(u);
    return d === "proxy" ? this.proxy : "";
  }

  dispatch(opts: any, handler: any): boolean {
    let u: URL;
    try { u = new URL(String(opts.origin)); } catch { return this.direct.dispatch(opts, handler); }
    const d = this.decide(u);
    if (d === "direct") return this.direct.dispatch(opts, handler);
    if (d === "proxy") { this.noteProxied(u); return this.proxied.dispatch(opts, handler); }
    // 还没试过：先试直连（同一主机同时只试一次），定了再发
    void this.learn(u).then((r) => {
      if (r.via === "proxy" && !this.down) { this.noteProxied(u); this.proxied.dispatch(opts, handler); }
      else this.direct.dispatch(opts, handler);
    }).catch((e) => {
      // 发不出去（参数不对之类）：按 undici 两种 handler 的写法把错误交回去，别变成没人接的 rejection
      try { if (typeof handler.onResponseError === "function") handler.onResponseError(null, e); else handler.onError?.(e); } catch { /* 交不回去就算了 */ }
    });
    return true;
  }

  // undici 的 close / destroy 有「带回调」「返回 Promise」两种调法，都得认
  close(cb?: () => void): any {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const p = Promise.allSettled([this.direct.close(), this.proxied.close()]).then(() => {});
    if (typeof cb === "function") { void p.then(cb); return; }
    return p;
  }
  destroy(err?: Error | null | (() => void), cb?: () => void): any {
    if (typeof err === "function") { cb = err; err = null; }
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const e = (err as Error | null) ?? null;
    const p = Promise.allSettled([this.direct.destroy(e), this.proxied.destroy(e)]).then(() => {});
    if (typeof cb === "function") { void p.then(cb); return; }
    return p;
  }

  /**
   * 刚才那条路没走通，换另一条试（查新版本用）：握手通了、实际慢得传不动的，decide 看不出来。
   * 主人指定过怎么走的（全部走代理、两个名单）不换；代理挂着也不换。
   */
  other(u: URL): { name: string; dispatcher: Dispatcher } | null {
    const host = u.hostname.toLowerCase();
    if (this.down || this.mode === "all" || this.local(host) || hostIn(host, this.directHosts) || hostIn(host, this.proxyHosts)) return null;
    return this.decide(u) === "proxy" ? { name: "直连", dispatcher: this.direct } : { name: "代理", dispatcher: this.proxied };
  }

  status(): ProxyStatus {
    return { proxy: this.proxy, mode: this.mode, down: this.down ? { ...this.down } : null,
      routes: [...this.routes.values()].filter((r) => this.now() - r.at < ROUTE_TTL_MS).sort((a, b) => b.at - a.at).slice(0, 50) };
  }
  /** 忘掉试过的结果（管理界面「重新判断」） */
  forget() { this.routes.clear(); }

  private key(u: URL) { return `${u.hostname.toLowerCase()}:${u.port || (u.protocol === "https:" ? 443 : 80)}`; }
  private noteProxied(u: URL) {
    const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
    this.lastProxied = { host: u.hostname.replace(/^\[|\]$/g, ""), port, at: this.now() };
  }

  private learn(u: URL): Promise<RouteInfo> {
    const k = this.key(u);
    let p = this.probing.get(k);
    if (!p) {
      const host = u.hostname.replace(/^\[|\]$/g, ""), secure = u.protocol === "https:" || u.protocol === "wss:";
      const port = Number(u.port) || (secure ? 443 : 80);
      p = this.probe(host, port, secure).catch((e) => String(e?.message ?? e)).then((why) => {
        const r: RouteInfo = { host: k, via: why ? "proxy" : "direct", why: why ? `直连不通（${why}）` : "直连能通", at: this.now() };
        const prev = this.routes.get(k);
        if (!prev || prev.via !== r.via) console.log(`[net] ${r.via === "direct" ? "↔️ " : "🛰️ "} ${k} ${r.via === "direct" ? "直连" : "走代理"}：${r.why}`);
        this.routes.set(k, r);
        return r;
      }).finally(() => this.probing.delete(k));
      this.probing.set(k, p);
    }
    return p;
  }

  private schedule(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.check().finally(() => {
      const busy = this.down || (this.lastProxied && this.now() - this.lastProxied.at < 5 * 60_000);
      if (this.timer !== null) this.schedule(busy ? HEALTH_EVERY_MS : HEALTH_IDLE_MS);
    }); }, ms);
    this.timer.unref?.();
  }

  /** 看一眼代理：连着两次不行就先全部直连，好了就切回（测试里直接调） */
  async check(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      // http:// 的站没有 TLS 可握，只看代理端口通不通
      const last = this.lastProxied?.port === 80 ? null : this.lastProxied;
      let why = await this.probeP(this.proxy, last);
      // 不通也可能是那个站自己的问题。代理挂着的时候没有新请求走它，不换一个试的话会一直以为没恢复
      if (why && last) why = await this.probeP(this.proxy, PROXY_REF);
      if (why) {
        if (++this.fails >= 2 && !this.down) {
          this.down = { since: this.now(), why };
          console.log(`[net] ⚠️  代理 ${shown(this.proxy)} 连不上（${why}），先全部直连；代理恢复了自动切回`);
          this.onEvent({ kind: "down", why, proxy: this.proxy });
        }
      } else {
        this.fails = 0;
        if (this.down) {
          const secs = Math.round((this.now() - this.down.since) / 1000);
          this.down = null;
          console.log(`[net] ✅ 代理 ${shown(this.proxy)} 恢复了（断了 ${Math.round(secs / 60)} 分钟），切回${this.mode === "all" ? "全部走代理" : "按需走代理"}`);
          this.onEvent({ kind: "up", why: "", proxy: this.proxy, downSecs: secs });
        }
      }
    } finally { this.checking = false; }
  }
}

const shown = (p: string) => p.replace(/\/\/[^@/]*@/, "//***@");

let current = "";
let router: NetRouter | null = null;
let listener: (e: ProxyEvent) => void = () => {};

/** 生效中的代理（空 = 直连），给日志和管理界面看 */
export const activeProxy = () => current;
/** 代理现在的情况（管理界面「设置 → 工具」显示） */
export const proxyStatus = (): ProxyStatus | null => router?.status() ?? null;
export const forgetRoutes = () => router?.forget();
/** 代理挂了 / 恢复了：主程序记 health、打日志 */
export const onProxyEvent = (f: (e: ProxyEvent) => void) => { listener = f; };
/** 不走全局 dispatcher 的下载（在线更新）问一句：这个地址走不走代理 */
export const proxyFor = async (url: URL): Promise<string> => (router ? router.proxyFor(url) : "");

export function applyProxy(c: ProxyConfig | string, env: NodeJS.ProcessEnv = process.env): string {
  const cfg: ProxyConfig = typeof c === "string" ? { proxy: c } : c;
  const fromEnv = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || "";
  let p = String(cfg.proxy ?? "").trim() || fromEnv;
  if (p && !p.includes("://")) p = `http://${p}`;                 // 「127.0.0.1:7890」这样写的很多
  const old = router;
  let made: NetRouter | null = null;
  if (p) {
    const noProxy = String(env.NO_PROXY || env.no_proxy || "").split(",").map(normHost).filter((h) => h && h !== "*");
    try { made = new NetRouter(p, { mode: cfg.proxyMode, proxyHosts: cfg.proxyHosts, directHosts: [...(cfg.directHosts ?? []), ...noProxy], onEvent: (e) => listener(e) }); }
    catch (e: any) {
      // 写错了也得让服务端起来，主人才打得开管理界面去改
      const why = `代理地址写得不对（${e?.message ?? e}），先全部直连`;
      console.log(`[net] ⚠️  ${shown(p)}：${why}`);
      listener({ kind: "down", why, proxy: p });
      p = "";
    }
  }
  if (!made) {
    router = null;
    if (current) setGlobalDispatcher(new Agent());
    current = "";
  } else {
    router = made;
    setGlobalDispatcher(router);
    current = p;
  }
  // 旧的那个不再接新请求；正在进行的让它做完
  if (old) void old.close().catch(() => {});
  return current;
}

/** 联网工具用的 fetch：undici 自己的实现，一定跟着上面设的全局 dispatcher 走 */
export const proxiedFetch = undiciFetch as unknown as typeof fetch;

/** 换另一条路（直连 ↔ 代理）的 fetch；没配代理、或主人指定过怎么走时是 null */
export function otherRoute(url: string): { name: string; fetch: typeof fetch } | null {
  const o = router?.other(new URL(url));
  return o ? { name: o.name, fetch: ((i: any, init: any) => undiciFetch(i, { ...init, dispatcher: o.dispatcher })) as unknown as typeof fetch } : null;
}
