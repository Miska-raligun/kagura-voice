import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pickApp, readMeta, writeMeta, type Launched } from "../src/launcher.ts";
import { appAssetName, appFailed, appFallback, confirmApp, installApp } from "../src/util/appupdate.ts";
import { SelfUpdater } from "../src/util/selfupdate.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "kagura-app-"));
const KEY = Symbol.for("kagura.app");
let dir: string, st: Launched;
const pack = (code: string) => { const f = path.join(dir, "p.br"); fs.writeFileSync(f, zlib.brotliCompressSync(Buffer.from(code))); return f; };
const ok = async () => "";
beforeEach(() => { dir = tmp(); st = { base: "1.0.0", dir, running: "" }; });
afterEach(() => { delete (globalThis as any)[KEY]; });

describe("只更新代码：启动时用哪份", () => {
  it("装好就用；换过安装包、换了 Node、文件被改过都不用", async () => {
    expect(pickApp(dir, "1.0.0", true)).toBeNull();
    await installApp(pack("新代码"), "1.0.1", st, ok);
    const f = pickApp(dir, "1.0.0", false)!;
    expect(fs.readFileSync(f, "utf8")).toBe("新代码");
    expect(pickApp(dir, "1.0.2", false)).toBeNull();
    expect(pickApp(dir, "0.9.0", false)).toBeNull();                 // 装回老版本，就该是老版本
    expect(pickApp(dir, "1.0.0", false, "1.2.3")).toBeNull();
    fs.appendFileSync(f, "x");
    expect(pickApp(dir, "1.0.0", false)).toBeNull();
  });
  it("没确认能用之前只试两次，再退回；子命令不计次；确认过就不再计", async () => {
    await installApp(pack("a"), "1.0.1", st, ok);
    for (let i = 0; i < 5; i++) expect(pickApp(dir, "1.0.0", false)).toBeTruthy();
    expect(pickApp(dir, "1.0.0", true)).toBeTruthy();
    expect(pickApp(dir, "1.0.0", true)).toBeTruthy();
    expect(pickApp(dir, "1.0.0", true)).toBeNull();
    expect(appFallback(st)?.version).toBe("1.0.1");
    expect(appFailed("1.0.1", st)).toBeTruthy();
    expect(appFailed("1.0.2", st)).toBe("");
    await installApp(pack("b"), "1.0.2", st, ok);                    // 下一版重新开始
    st.running = pickApp(dir, "1.0.0", true)!;
    confirmApp(st);
    for (let i = 0; i < 5; i++) expect(pickApp(dir, "1.0.0", true)).toBe(st.running);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".cjs"))).toHaveLength(1);   // 旧代码删掉了
  });
  it("起不来先退回更新前那份，不是一下退到安装包自带的", async () => {
    await installApp(pack("好的"), "1.0.1", st, ok);
    st.running = pickApp(dir, "1.0.0", true)!;
    confirmApp(st);
    await installApp(pack("会崩"), "1.0.2", st, ok);
    expect(fs.existsSync(st.running)).toBe(true);
    pickApp(dir, "1.0.0", true); pickApp(dir, "1.0.0", true);
    expect(pickApp(dir, "1.0.0", true)).toBe(st.running);
    expect(readMeta(dir)).toMatchObject({ version: "1.0.1", ok: true });
    expect(appFallback(st)).toMatchObject({ version: "1.0.2" });
    await installApp(pack("修好了"), "1.0.3", st, ok);
    expect(appFallback(st)).toBeNull();
  });
  it("试跑没过不换，原来的照用", async () => {
    await installApp(pack("a"), "1.0.1", st, ok);
    await expect(installApp(pack("坏的"), "1.0.2", st, async () => "加载不了")).rejects.toThrow("加载不了");
    expect(readMeta(dir)!.version).toBe("1.0.1");
  });
  it("记录里的文件名带路径的不认", () => {
    writeMeta(dir, { version: "1", base: "1.0.0", node: process.versions.node, file: "../evil.cjs", sha256: "x" });
    expect(readMeta(dir)).toBeNull();
  });
});

describe("只更新代码：在线更新", () => {
  const full = Buffer.from("full deb"), sha = (b: Buffer) => `sha256:${crypto.createHash("sha256").update(b).digest("hex")}`;
  const run = async (version = "1.0.1") => {
    const small = zlib.brotliCompressSync(Buffer.from(`console.log(${JSON.stringify(version)})`));
    const got: string[] = []; let restarts = 0;
    const f = (async (u: string) => { got.push(u); return new Response(new Uint8Array(u === "small" ? small : full)); }) as any;
    const info: any = { newer: true, latest: "1.0.1", assets: [
      { name: appAssetName("1.0.1"), url: "small", size: small.length, digest: sha(small) }, { name: "kagura_1.0.1_amd64.deb", url: "full", size: full.length, digest: sha(full) }] };
    const s = await new SelfUpdater(tmp(), f, "deb", undefined, { restart: () => { restarts++; } }).install(info);
    return { got, restarts, phase: s.phase };
  };
  it("老安装包没有启动器：照旧下完整的", async () => { expect(await run()).toEqual({ got: ["full"], restarts: 0, phase: "manual" }); });
  it("试跑过不了（这里 process.execPath 是 node，版本对不上）：改下完整的", async () => {
    (globalThis as any)[KEY] = st;
    expect(await run()).toEqual({ got: ["small", "full"], restarts: 0, phase: "manual" });
    expect(readMeta(dir)).toBeNull();
  });
  it("这一版试过没起来：直接下完整的", async () => {
    (globalThis as any)[KEY] = st;
    writeMeta(dir, { version: "1.0.1", base: "1.0.0", node: process.versions.node, file: "x.cjs", sha256: "x", failed: "崩了" });
    expect((await run()).got).toEqual(["full"]);
  });
});

it("下载前同时测各个源，先用最快的；没连上的放最后", async () => {
  const body = Buffer.alloc(600_000, 7), order: string[] = [];
  const f = (async (u: string, init: any) => {
    const probe = /bytes=0-\d/.test(init?.headers?.range ?? ""), who = u.startsWith("https://fast") ? "fast" : u.startsWith("https://slow") ? "slow" : "gh";
    if (who === "gh") throw new Error("reset");
    if (!probe) { order.push(who); return new Response(new Uint8Array(body)); }
    await new Promise((r) => setTimeout(r, who === "slow" ? 150 : 5));
    return new Response(new Uint8Array(body.subarray(0, 262144)), { status: 206 });
  }) as any;
  const url = "https://github.com/o/r/releases/download/v1/kagura_1.0.1_amd64.deb";
  const u = new SelfUpdater(tmp(), f, "deb", undefined, { mirrors: ["https://slow.com", "https://fast.com"], probeMin: 1000 });
  const s = await u.install({ newer: true, latest: "1.0.1", assets: [{ name: "kagura_1.0.1_amd64.deb", url, size: body.length, digest: `sha256:${crypto.createHash("sha256").update(body).digest("hex")}` }] } as any);
  expect(s.phase).toBe("manual");
  expect(order).toEqual(["fast"]);
});
