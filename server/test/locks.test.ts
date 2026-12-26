// 会话锁：串行、出错也放行、等锁超时不插队；全局名额不漏
import { describe, it, expect } from "vitest";
import { Semaphore, SessionLocks } from "../src/agent/locks.ts";

/** 一个手动放行的活 */
function gate<T = void>() {
  let open!: (v: T) => void, fail!: (e: Error) => void;
  const p = new Promise<T>((r, j) => { open = r; fail = j; });
  return { p, open, fail };
}
const locks = () => new SessionLocks(() => "测试");

describe("SessionLocks", () => {
  it("同一会话按先后一轮一轮来，不同会话互不相干", async () => {
    const l = locks(), a = gate(), log: string[] = [];
    const p1 = l.serial("s", async () => { log.push("1 开始"); await a.p; log.push("1 结束"); });
    const p2 = l.serial("s", async () => { log.push("2"); });
    await l.serial("别的会话", async () => { log.push("别的"); });
    expect(log).toEqual(["1 开始", "别的"]);
    expect(l.queued.get("s")).toBe(1);
    a.open();
    await Promise.all([p1, p2]);
    expect(log).toEqual(["1 开始", "别的", "1 结束", "2"]);
    await l.whenIdle("s");
    expect(l.queued.has("s")).toBe(false);
  });

  it("前一轮抛错（包括同步抛）也放行后面的，错误只给它自己的调用者", async () => {
    const l = locks();
    const bad = l.serial("s", async () => { throw new Error("模型挂了"); });
    const sync = l.serial("s", (() => { throw new Error("同步抛"); }) as any);
    const good = l.serial("s", async () => "好");
    await expect(bad).rejects.toThrow("模型挂了");
    await expect(sync).rejects.toThrow("同步抛");
    expect(await good).toBe("好");
    await l.whenIdle("s");
    expect(l.busy("s")).toBe(false);
  });

  it("等锁超时：自己放弃、活不执行；排在它后面的仍要等前面真的完了，不能两轮同时跑", async () => {
    const l = locks(), a = gate();
    let running = 0, peak = 0, ranLate = false;
    const work = async (w?: Promise<void>) => { peak = Math.max(peak, ++running); await w; running--; };
    const p1 = l.serial("s", () => work(a.p));
    const late = l.serial("s", async () => { ranLate = true; }, 5, "正忙");
    const p3 = l.serial("s", () => work());
    await expect(late).rejects.toThrow("正忙");
    expect(running).toBe(1);                    // 第三个没趁机插进来
    a.open();
    await Promise.all([p1, p3]);
    expect(peak).toBe(1);
    expect(ranLate).toBe(false);
    await l.whenIdle("s");
    expect(l.busy("s")).toBe(false);
  });
});

describe("Semaphore", () => {
  it("名额用完就排队，按先后补上；全部还回来之后名额数不变", async () => {
    const s = new Semaphore(2), got: number[] = [];
    await s.acquire(); await s.acquire();
    const waits = [1, 2].map((i) => s.acquire().then(() => got.push(i)));
    await Promise.resolve();
    expect(got).toEqual([]);
    s.release(); await waits[0];
    expect(got).toEqual([1]);
    s.release(); await waits[1];
    s.release(); s.release();
    await s.acquire(); await s.acquire();       // 又能拿到两个
    let third = false;
    const p = s.acquire().then(() => { third = true; });
    await Promise.resolve();
    expect(third).toBe(false);                  // 没有凭空多出来第三个
    s.release(); await p;
  });
});
