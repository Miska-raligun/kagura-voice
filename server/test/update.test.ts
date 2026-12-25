import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { UpdateChecker, releasesUrl } from "../src/util/update.ts";
import { NetRouter } from "../src/util/proxy.ts";

const list = JSON.stringify([{ tag_name: "v1.0.0-rc.9", html_url: "https://x", body: "说明".repeat(200) }]);
let srv: http.Server | null = null;
afterEach(() => { srv?.closeAllConnections(); srv?.close(); srv = null; });
const serve = (h: http.RequestListener) => new Promise<string>((ok) => {
  srv = http.createServer(h).listen(0, "127.0.0.1", () => ok(`http://127.0.0.1:${(srv!.address() as any).port}/`));
});

describe("检查更新", () => {
  it("预览版只拉几个；正式版只问最新的正式版，没有就当已是最新", async () => {
    expect(releasesUrl("1.0.0-rc.1")).toMatch(/per_page=5$/);
    expect(releasesUrl("1.0.0")).toMatch(/\/latest$/);
    const none = new UpdateChecker("1.0.0", (async () => new Response("{}", { status: 404 })) as any);
    const i = (await none.check())!;
    expect(i.newer).toBe(false);
    expect(i.error).toBeUndefined();
    const one = new UpdateChecker("1.0.0", (async () => Response.json({ tag_name: "v1.0.1" })) as any);
    expect((await one.check())!).toMatchObject({ latest: "1.0.1", newer: true });
  });
  it("慢但一直在传：总时间超过限时也能查完", async () => {
    const buf = Buffer.from(list);
    const url = await serve(async (_q, r) => {
      for (let i = 0; i < 10; i++) { r.write(buf.subarray(Math.floor(i * buf.length / 10), Math.floor((i + 1) * buf.length / 10))); await new Promise((x) => setTimeout(x, 80)); }
      r.end();
    });
    expect((await new UpdateChecker("1.0.0-rc.1", fetch, url, { stallMs: 400 }).check())!).toMatchObject({ latest: "1.0.0-rc.9", newer: true });
  });
  it("传到一半卡住：换另一条路；都不通时说人话，之前查到的新版本留着", async () => {
    let ok = true;
    const url = await serve((_q, r) => { r.write("["); });
    const c = new UpdateChecker("1.0.0-rc.1", fetch, url, { stallMs: 150,
      other: () => ({ name: "代理", fetch: (async () => { if (ok) return new Response(list); throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } }); }) as any }) });
    const [a, b] = await Promise.all([c.check(), c.check()]);
    expect(a).toBe(b);
    expect(a!.error).toBeUndefined();
    ok = false;
    const i = (await c.check())!;
    expect(i.error).toBe("长时间没有收到数据；改用代理：连接被重置（ECONNRESET）");
    expect(i).toMatchObject({ latest: "1.0.0-rc.9", newer: true });
  });
  it("主人指定过怎么走的不换路", async () => {
    const u = new URL("https://api.github.com/x");
    const mk = (o: any) => new NetRouter("http://127.0.0.1:1", { health: false, probe: async () => "", ...o });
    const auto = mk({}), all = mk({ mode: "all" }), direct = mk({ directHosts: ["github.com"] });
    expect(auto.other(u)!.name).toBe("代理");
    expect(all.other(u)).toBe(null);
    expect(direct.other(u)).toBe(null);
    await Promise.all([auto.close(), all.close(), direct.close()]);
  });
});
