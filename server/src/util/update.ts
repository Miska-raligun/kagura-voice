// 新版本提醒：定时查 GitHub Releases，有更新就在管理界面总览和 IM 的 /status 里提示（不会自动下载安装）。
// 当前是预览版（带 -rc / -beta）就连预览版一起比；正式版只提示正式版。config.json 写 "update_check": false 可关掉。
//
// 请求要小、别按总时长掐（LRN 2026-12-25，症状「检查更新老是 The operation was aborted due to timeout」）：以前一次拉 30 个版本，
// 每个版本的说明又带着全部历史，压缩后还有 776KB，限 15 秒收完——低于 50KB/s 就必然失败。现在只拉几个，按「多久没收到数据」算超时，
// 一条路不通换另一条（直连 ↔ 代理），还不行过一会儿自己再试。校验和从这里来，所以不走加速镜像。
import semver from "semver";
import { netReason } from "./selfupdate.ts";

const API = "https://api.github.com/repos/Miska-raligun/kagura-voice/releases";
/** 预览版看最近几个；正式版只问最新的正式版（前面可能压着一堆预览版） */
export const releasesUrl = (current: string) => (semver.prerelease(current) ? `${API}?per_page=5` : `${API}/latest`);
/** 这么久没收到任何数据（含连接）就算这条路不通 */
const STALL_MS = 20_000;
/** 一条路最多花这么久 */
const TOTAL_MS = 90_000;
/** 查失败了多久后自己再试 */
const RETRY_MS = 15 * 60_000;
/** digest 是 GitHub 接口给的「sha256:<hex>」，走镜像下载时靠它校验（镜像返回的东西不可信） */
export interface UpdateAsset { name: string; url: string; size: number; digest?: string }
export interface UpdateInfo { current: string; latest: string; url: string; notes: string; publishedAt: string; checkedAt: number; newer: boolean; error?: string; assets?: UpdateAsset[] }

export function pickLatest(current: string, releases: any[]): { tag: string; url: string; notes: string; publishedAt: string; assets: UpdateAsset[] } | null {
  const pre = !!semver.prerelease(current);
  const ok = releases
    .filter((r) => !r.draft && semver.valid(String(r.tag_name ?? "").replace(/^v/, "")))
    .map((r) => ({ v: String(r.tag_name).replace(/^v/, ""), r }))
    .filter((x) => pre || !semver.prerelease(x.v))
    .sort((a, b) => semver.rcompare(a.v, b.v));
  const top = ok[0];
  return top ? {
    tag: top.v, url: top.r.html_url ?? "", notes: String(top.r.body ?? "").slice(0, 800), publishedAt: top.r.published_at ?? "",
    assets: (top.r.assets ?? []).map((a: any) => ({ name: String(a.name), url: String(a.browser_download_url), size: Number(a.size ?? 0), ...(a.digest ? { digest: String(a.digest) } : {}) })),
  } : null;
}

export class UpdateChecker {
  info: UpdateInfo | null = null;
  private timer: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  private checking: Promise<UpdateInfo | null> | null = null;
  private url: string;
  private stallMs: number;
  /** other：第一条路不通时换的那条（直连 ↔ 代理），没有就返回 null */
  constructor(private current: string, private fetchFn: typeof fetch = fetch, url?: string,
              private opts: { other?: (url: string) => { name: string; fetch: typeof fetch } | null; stallMs?: number } = {}) {
    this.url = url || releasesUrl(current);
    this.stallMs = opts.stallMs ?? STALL_MS;
  }

  private async load(f: typeof fetch): Promise<any[]> {
    const ac = new AbortController();
    const stop = () => ac.abort();
    let timer = setTimeout(stop, this.stallMs);
    const total = setTimeout(stop, TOTAL_MS);
    try {
      const r = await f(this.url, { headers: { accept: "application/vnd.github+json", "user-agent": "kagura" }, signal: ac.signal });
      if (r.status === 404) return [];                      // 还没发过正式版
      if (!r.ok) throw new Error(r.status === 403 || r.status === 429 ? `GitHub 暂时限制了查询次数，过一会儿再试（HTTP ${r.status}）` : `HTTP ${r.status}`);
      const chunks: Uint8Array[] = [];
      for await (const c of r.body as any as AsyncIterable<Uint8Array>) { chunks.push(c); clearTimeout(timer); timer = setTimeout(stop, this.stallMs); }
      const j = JSON.parse(Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, ""));
      return Array.isArray(j) ? j : [j];
    } finally { clearTimeout(timer); clearTimeout(total); }
  }

  private async releases(): Promise<any[]> {
    try { return await this.load(this.fetchFn); }
    catch (e) {
      const alt = this.opts.other?.(this.url);
      if (!alt) throw new Error(netReason(e));
      console.log(`[update] 查新版本没成功（${netReason(e)}），改用${alt.name}再试`);
      try { return await this.load(alt.fetch); }
      catch (e2) { throw new Error(`${netReason(e)}；改用${alt.name}：${netReason(e2)}`); }
    }
  }

  /** 同时只查一次：正在查的时候再点，等同一个结果 */
  check(): Promise<UpdateInfo | null> {
    return this.checking ??= this.run().finally(() => { this.checking = null; });
  }

  private async run(): Promise<UpdateInfo | null> {
    if (!semver.valid(this.current)) return null;          // 开发版（dev）不查
    if (this.retry) { clearTimeout(this.retry); this.retry = null; }
    try {
      const top = pickLatest(this.current, await this.releases())
        ?? { tag: this.current, url: "", notes: "", publishedAt: "", assets: [] };
      this.info = { current: this.current, latest: top.tag, url: top.url, notes: top.notes, publishedAt: top.publishedAt, assets: top.assets, checkedAt: Date.now() / 1000, newer: semver.gt(top.tag, this.current) };
      if (this.info.newer) console.log(`[update] 🆕 有新版本 ${top.tag}（当前 ${this.current}）：${top.url}`);
    } catch (e: any) {
      this.info = { ...(this.info ?? { current: this.current, latest: "", url: "", notes: "", publishedAt: "", newer: false }), checkedAt: Date.now() / 1000, error: String(e.message) };
      console.log(`[update] ⚠️  查新版本失败：${e.message}`);
      if (this.timer) { this.retry = setTimeout(() => { void this.check(); }, RETRY_MS); this.retry.unref(); }
    }
    return this.info;
  }

  /** 启动 30 秒后查一次，之后每 12 小时一次 */
  start() {
    setTimeout(() => { this.check(); }, 30_000).unref();
    this.timer = setInterval(() => { this.check(); }, 12 * 3600_000);
    this.timer.unref();
  }

  /** 给 /status 之类用的一行 */
  line(): string {
    return this.info?.newer ? `有新版本 ${this.info.latest}（当前 ${this.info.current}）：${this.info.url}` : "";
  }
}
