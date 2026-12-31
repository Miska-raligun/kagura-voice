// 待办：静默时段才自动做、一次一件、定了时间到点做、早上汇报、撤销 / 重新排队、重启恢复、agent 工具
import { describe, it, expect, vi, afterEach } from "vitest";
import { A2A } from "../src/agent/a2a.ts";
import { Scheduler } from "../src/agent/scheduler.ts";
import path from "node:path";
import { makeRuntime } from "./helpers.ts";
import { TaskQueue, nextWindowStart, verdictOf, MAX_ROUNDS, MAX_PUSHBACKS, type TaskHost } from "../src/agent/tasks.ts";
import { taskTools, parseWhen } from "../src/agent/tools/tasks.ts";
import type { RunScope } from "../src/agent/scope.ts";

/** 今天本地时间 hh:mm 的秒数 */
const at = (h: number, m = 0) => { const d = new Date(); d.setHours(h, m, 0, 0); return d.getTime() / 1000; };

function setup(hostPatch: Partial<TaskHost> = {}) {
  const { root, reg, rt, fake } = makeRuntime();
  const runs: any[] = [], reports: any[] = [];
  let release: (() => void) | null = null;
  const host: TaskHost = {
    ...(hostPatch.limits ? { limits: hostPatch.limits } : {}),
    run: async (req) => { runs.push(req); if (hostPatch.run) return hostPatch.run(req); return { text: `做完了：${req.sessionKey}\n状态：完成`, meta: {}, toolCalls: [], usage: { input: 10, output: 5, cost: 0.01 } }; },
    report: async (agentId, origin, text) => { reports.push({ agentId, origin, text }); return origin || ""; },
  };
  const q = new TaskQueue(path.join(root, "system.sqlite"), reg, host);
  return { q, reg, rt, fake, runs, reports, root, host, release };
}

describe("待办", () => {
  it("看过结果写意见：接着原来的会话马上改，意见和原来的要求都带上；改完意见清掉、再汇报一次", async () => {
    let n = 0;
    const { q, runs } = setup({ run: async () => ({ text: `第 ${++n} 版\n状态：完成`, meta: {}, toolCalls: [], usage: { input: 1, output: 1, cost: 0 } }) as any });
    const t = q.add({ agent: "main", title: "写周报", detail: "写到 week.md" });
    expect(() => q.revise(t.id, "改")).toThrow();                 // 还没做过
    q.runNow(t.id); await q.idle();
    q.get(t.id);
    expect(() => q.revise(t.id, "  ")).toThrow("要写清楚");
    q.revise(t.id, "第 2 行太啰嗦"); await q.idle();                // 白天也马上做
    expect(runs).toHaveLength(2);
    expect(runs[1].sessionKey).toBe(runs[0].sessionKey);
    expect(runs[1].text).toContain("第 2 行太啰嗦"); expect(runs[1].text).toContain("写到 week.md");
    expect(q.get(t.id)).toMatchObject({ status: "done", result: "第 2 版", reported: false });
    expect(q.get(t.id)!.feedback).toBeUndefined();
  });
  it("按意见改的时候失败了：意见还在，能再试；从头开始就不带了", async () => {
    let fail = false;
    const { q, runs } = setup({ run: async () => { if (fail) throw new Error("模型挂了"); return { text: "好\n状态：完成", meta: {}, toolCalls: [], usage: { input: 1, output: 1, cost: 0 } } as any; } });
    const t = q.add({ agent: "main", title: "x", detail: "y" });
    q.runNow(t.id); await q.idle();
    fail = true; q.revise(t.id, "标题换掉"); await q.idle();
    expect(q.get(t.id)).toMatchObject({ status: "failed", feedback: "标题换掉", result: "好" });
    fail = false; expect(q.requeue(t.id, { resume: false }).feedback).toBeUndefined(); q.runNow(t.id); await q.idle();
    expect(runs.at(-1).text).not.toContain("标题换掉");
  });

  it("没定时间的只在静默时段自动做；定了时间的到点就做；一次只做一件", async () => {
    const { q, runs } = setup();
    const a = q.add({ agent: "main", title: "修 bug", detail: "修好登录页", origin: "feishu:fs:u1" });
    const b = q.add({ agent: "main", title: "整理资料", detail: "整理下载文件夹" });
    expect(await q.tick(at(14))).toBe(null);                  // 白天不做
    expect(await q.tick(at(3))).toBe(a.id);                   // 静默时段：先排的先做
    expect(await q.tick(at(3))).toBe(null);                   // 正在做一件，不并发
    await q.idle();
    expect(q.get(a.id)!.status).toBe("done");
    expect(runs[0]).toMatchObject({ purpose: "task", sessionKey: `main:task:${a.id}`, kind: "isolated", trusted: true, origin: "feishu:fs:u1", maxSecs: 3600 });
    expect(runs[0].toolAllow("task_add")).toBe(false);
    expect(runs[0].toolAllow("exec")).toBe(true);
    expect(runs[0].text).toContain("修好登录页");
    expect(await q.tick(at(3, 30))).toBe(b.id);
    await q.idle();
    expect(q.get(b.id)!.status).toBe("done");
    // 白天定了时间的到点就做
    const c = q.add({ agent: "main", title: "下午跑测试", detail: "跑一遍测试", run_at: at(15) });
    expect(await q.tick(at(14))).toBe(null);
    expect(await q.tick(at(15, 1))).toBe(c.id);
    await q.idle();
    expect(q.get(c.id)!.status).toBe("done");
  });

  it("夜里做完的早上汇报，同一来源合成一条；关掉自动执行后静默时段也不做", async () => {
    const { q, reports } = setup();
    const a = q.add({ agent: "main", title: "A", detail: "a", origin: "device:cores3" });
    const b = q.add({ agent: "main", title: "B", detail: "b", origin: "device:cores3" });
    q.add({ agent: "main", title: "C", detail: "c", origin: "feishu:fs:u1" });
    for (let i = 0; i < 3; i++) { await q.tick(at(2, i)); await q.idle(); }
    expect([a, b].every((x) => q.get(x.id)!.status === "done")).toBe(true);
    expect(await q.report(at(3))).toBe(0);                    // 半夜不出声
    expect(await q.report(at(7))).toBe(0);                    // 还没到汇报时间
    expect(await q.report(at(8, 5))).toBe(3);
    expect(reports).toHaveLength(2);
    const dev = reports.find((r) => r.origin === "device:cores3");
    expect(dev.text).toMatch(/2 件待办[\s\S]*「A」做完了[\s\S]*「B」做完了/);
    expect(dev.text).not.toContain("状态：");               // 状态行是给系统看的，不念给主人
    expect(q.get(a.id)!.reported).toBe(true);
    expect(await q.report(at(9))).toBe(0);                    // 不重复汇报

    q.setSettings({ auto: false });
    const d = q.add({ agent: "main", title: "D", detail: "d" });
    expect(await q.tick(at(3))).toBe(null);
    expect(q.runNow(d.id).status === "running" || q.get(d.id)!.status === "running").toBe(true);   // 手动执行不管时段
    await q.idle();
    expect(q.get(d.id)!.status).toBe("done");
    expect(() => q.setSettings({ window: "1点到6点" })).toThrow(/格式/);
  });

  it("撤销、改时间、重新排队、失败记原因、重启后接着排队", async () => {
    let gate: () => void = () => {};
    const { q, root, reg } = setup({ run: (req) => new Promise((ok, bad) => {
      req.signal?.addEventListener("abort", () => bad(new Error("aborted")));
      gate = () => ok({ text: "ok\n状态：完成", meta: {}, toolCalls: [], usage: { input: 0, output: 0, cost: 0 } });
    }) });
    const a = q.add({ agent: "main", title: "A", detail: "a" });
    const b = q.add({ agent: "main", title: "B", detail: "b" });
    q.update(b.id, { run_at: at(23), detail: "改过的 b" });
    expect(q.get(b.id)).toMatchObject({ run_at: at(23), detail: "改过的 b" });
    await q.tick(at(3));
    expect(q.get(a.id)!.status).toBe("running");
    expect(() => q.update(a.id, { title: "x" })).toThrow(/排队/);
    q.cancel(a.id);                                            // 正在做的：中止
    await q.idle();
    expect(q.get(a.id)!.status).toBe("cancelled");
    q.requeue(a.id);
    expect(q.get(a.id)).toMatchObject({ status: "queued", run_at: null, attempts: 0 });
    q.cancel(b.id);
    expect(q.get(b.id)!.status).toBe("cancelled");

    // 重启：正在做的回到排队
    await q.tick(at(3));
    expect(q.get(a.id)!.status).toBe("running");
    const q2 = new TaskQueue(path.join(root, "system.sqlite"), reg, { run: async () => { throw new Error("模型挂了"); }, report: async () => "" });
    expect(q2.get(a.id)).toMatchObject({ status: "queued" });
    expect(q2.get(a.id)!.error).toMatch(/重启/);
    await q2.tick(at(3)); await q2.idle();
    expect(q2.get(a.id)).toMatchObject({ status: "failed", error: "模型挂了" });
    gate();
  });

  it("agent 工具：只在可信会话里有、执行待办时没有；记下来源和时间", async () => {
    const { q, reg } = setup();
    const agent = reg.get("main")!;
    const scope = (p: Partial<RunScope>): RunScope => ({ agentId: "main", sessionKey: "main:main", kind: "main", channel: "feishu", purpose: "chat", hop: 0, chain: [], meta: {}, trusted: true, ...p });
    expect(taskTools(q)(scope({ trusted: false }), agent)).toHaveLength(0);
    expect(taskTools(q)(scope({ purpose: "task" }), agent)).toHaveLength(0);
    const tools = taskTools(q)(scope({ origin: "feishu:fs:u1" }), agent);
    expect(tools.map((t) => t.name)).toEqual(["task_add", "task_list", "task_update", "task_cancel"]);
    const r: any = await tools[0].execute("1", { title: "重构", detail: "把 foo.ts 拆成两个文件" }, undefined as any);
    expect(r.content[0].text).toContain("已记下");
    const t = q.list()[0];
    expect(t).toMatchObject({ origin: "feishu:fs:u1", run_at: null, trusted: true, source: "agent" });
    const dev = taskTools(q)(scope({ channel: "device", deviceId: "cores3", origin: undefined }), agent);
    await dev[0].execute("2", { title: "x", detail: "y", when: "+2h" }, undefined as any);
    expect(q.list().find((x) => x.title === "x")).toMatchObject({ origin: "device:cores3" });
    expect(parseWhen("tonight")).toBe(null);
    expect(Math.abs(parseWhen("now")! - Date.now() / 1000)).toBeLessThan(2);
    expect(nextWindowStart("01:00-06:00", at(3))).toBe(at(3));
    expect(nextWindowStart("01:00-06:00", at(14))).toBe(at(1) + 86400);
  });

  it("验收：没写状态行 / 被截断就催她接着做；只有「完成」才算完成，其余记没做完、能接着做", async () => {
    const replies: any[] = [];
    const { q, runs } = setup({ run: async () => replies.shift() });
    const R = (text: string, stopReason = "stop") => ({ text, meta: {}, toolCalls: [], usage: { input: 1, output: 1, cost: 0 }, stopReason });
    // 第一轮只说了计划，第二轮被截断，第三轮才真做完
    replies.push(R("我先看看代码，接下来改 login.ts。"), R("改好了一半…\n状态：完成", "length"), R("改好了，测试通过。\n**状态：完成**"));
    const a = q.add({ agent: "main", title: "修 bug", detail: "修登录页" });
    await q.tick(at(3)); await q.idle();
    expect(runs.length).toBe(3);
    expect(runs[1].text).toContain("[继续待办]");
    expect(runs.every((r) => r.sessionKey === `main:task:${a.id}`)).toBe(true);
    expect(q.get(a.id)).toMatchObject({ status: "done", result: "改好了，测试通过。", tokens_in: 3 });

    // 一直不给结论：催满 MAX_ROUNDS 轮记为没做完
    for (let i = 0; i <= MAX_ROUNDS; i++) replies.push(R("我会去做的。"));
    const b = q.add({ agent: "main", title: "整理", detail: "整理资料" });
    await q.tick(at(3, 10)); await q.idle();
    expect(q.get(b.id)!.status).toBe("partial");
    expect(q.get(b.id)!.error).toMatch(/没给出「完成」/);
    expect(runs.length).toBe(3 + 1 + MAX_ROUNDS);

    // 自己说没做完 / 要主人决定
    replies.push(R("改了两个文件，第三个依赖装不上。\n状态：没做完：npm 装不上 sharp"));
    const c = q.add({ agent: "main", title: "升级依赖", detail: "升级依赖" });
    await q.tick(at(3, 20)); await q.idle();
    expect(q.get(c.id)).toMatchObject({ status: "partial", error: "没做完：npm 装不上 sharp", result: "改了两个文件，第三个依赖装不上。" });
    replies.push(R("方案写好了。\n状态：需要主人：选 A 还是 B"));
    const d = q.add({ agent: "main", title: "选型", detail: "对比方案" });
    await q.tick(at(3, 30)); await q.idle();
    expect(q.get(d.id)!.error).toBe("需要你决定：选 A 还是 B");
    expect(verdictOf("嗯\n> 状态：完成").v).toBe("done");
    expect(verdictOf("状态：完成，然后我还要…").v).toBe("done");
    expect(verdictOf("我之前说过状态：完成，但还有事").v).toBe("none");      // 状态行得单独成行

    // 继续做：接着原会话、提示词是「继续待办」；重新开始：清空会话
    const resets: string[] = [];
    (q as any).host.reset = (_a: string, k: string) => resets.push(k);
    q.requeue(c.id);
    expect(q.get(c.id)).toMatchObject({ status: "queued", resume: true });
    replies.push(R("装好了，全部升级完。\n状态：完成"));
    await q.tick(at(3, 40)); await q.idle();
    expect(runs.at(-1).text).toMatch(/^\[继续待办「升级依赖」\]/);
    expect(q.get(c.id)).toMatchObject({ status: "done", resume: false });
    expect(resets).toEqual([]);
    q.requeue(d.id, { resume: false });
    expect(resets).toEqual([`main:task:${d.id}`]);
  });
});

describe("额度用完接着做", () => {
  it("一轮被单轮上限叫停、没做完：换一轮新额度接着做，做完算完成；续轮有上限", async () => {
    let n = 0;
    const { q, runs } = setup({
      run: async () => {
        n++;
        if (n === 1) return { text: "做了一半。\n状态：没做完：额度用完了", meta: {}, toolCalls: [], usage: { input: 1, output: 1, cost: 0 }, guard: "本轮已用 3047k token" };
        if (n === 2) throw new Error("agent 停下了：本轮工具调用超过 40 次，叫她停手汇报也没停（多半在兜圈子）");
        return { text: "剩下的也做完了。\n状态：完成", meta: {}, toolCalls: [], usage: { input: 1, output: 1, cost: 0 } };
      },
    });
    const a = q.add({ agent: "main", title: "大活", detail: "很多步" });
    await q.tick(at(3)); await q.idle();
    expect(runs.length).toBe(3);
    expect(runs[1].text).toContain("额度");
    expect(runs[1].sessionKey).toBe(runs[0].sessionKey);           // 接着原会话
    expect(q.get(a.id)!.status).toBe("done");
    // 一直额度用完：续 2 轮后停下，记没做完
    const { q: q2, runs: runs2 } = setup({ run: async () => ({ text: "还差点。\n状态：没做完：额度用完了", meta: {}, toolCalls: [], usage: { input: 1, output: 1, cost: 0 }, guard: "超了" }) });
    const b = q2.add({ agent: "main", title: "更大的活", detail: "无穷多步" });
    await q2.tick(at(3)); await q2.idle();
    expect(runs2.length).toBe(3);
    expect(q2.get(b.id)!.status).toBe("partial");
  });
});

describe("她说「时间 / 额度不够、下一轮再做」就收工（2026-11-28，主人「头雕待办做了一周，每次都只分析没产出」）", () => {
  const R = (text: string, calls = 3) => ({ text, meta: {}, toolCalls: Array(calls).fill("read_file"), usage: { input: 1, output: 1, cost: 0 }, stopReason: "stop" });
  const HER = "这轮没法交付……卡点是这一轮的时间：方案都想清楚了，还没落进 build.py。本轮预算用完了。要不要我下一轮直接动手？\n状态：没做完：方案与数值已算实，build.py 尚未落笔";
  it("纯思考触顶后只在本件待办的后续轮次关闭思考", async () => {
    const replies = [{ ...R(HER), reasoningLimited: true }, R("好了。\n状态：完成"), R("好了。\n状态：完成")];
    const { q, runs } = setup({ run: async () => replies.shift()! });
    for (const title of ["第一件", "第二件"]) {
      const t = q.add({ agent: "main", title, detail: title });
      q.runNow(t.id); await q.idle();
      expect(q.get(t.id)?.status).toBe("done");
    }
    expect(runs.map(r => !!r.noThink)).toEqual([false, true, false]);
  });
  it("额度和时间都还多：顶回去（带真实数字），她接着动手做完；提示里一开始就写明真实额度", async () => {
    const replies = [R(HER), R("build.py 改好了，跑 Blender 导出了 STL，四视图看过了。\n状态：完成", 12)];
    const { q, runs } = setup({ run: async () => replies.shift()!, limits: () => ({ toolCalls: 240, tokens: 30_000_000 }) });
    const a = q.add({ agent: "main", title: "头雕", detail: "改 build.py 出 STL" });
    await q.tick(at(3)); await q.idle();
    expect(runs[0].text).toContain("这件待办最多做 60 分钟；每一轮最多 240 次工具调用");
    expect(runs[0].text).toContain("别因为觉得「时间不够」");
    expect(runs).toHaveLength(2);
    expect(runs[1].sessionKey).toBe(runs[0].sessionKey);
    expect(runs[1].text).toMatch(/这一轮只调了 3 次工具（每轮上限 240 次/);
    expect(runs[1].text).toContain("不是额度用完了");
    expect(runs[1].text).toContain("别再分析");
    expect(q.get(a.id)!.status).toBe("done");
  });

  it("一直推：最多顶回去 MAX_PUSHBACKS 次，之后照她说的记没做完；「需要主人：要不要下一轮动手」也算", async () => {
    const { q, runs } = setup({ run: async () => R(HER) });
    const a = q.add({ agent: "main", title: "头雕", detail: "改 build.py" });
    await q.tick(at(3)); await q.idle();
    expect(runs).toHaveLength(1 + MAX_PUSHBACKS);
    expect(q.get(a.id)!.status).toBe("partial");
    const replies = [R("方案写好了。\n状态：需要主人：要不要我下一轮直接动手改？"), R("改完了。\n状态：完成")];
    const { q: q2, runs: runs2 } = setup({ run: async () => replies.shift()! });
    const b = q2.add({ agent: "main", title: "x", detail: "y" });
    await q2.tick(at(3)); await q2.idle();
    expect(runs2).toHaveLength(2);
    expect(q2.get(b.id)!.status).toBe("done");
  });

  it("真卡住了（不是推给时间）、或者单件时间真的不多了：不顶回去", async () => {
    const { q, runs } = setup({ run: async () => R("Blender 启动就崩，日志里是 GPU 驱动报错。\n状态：没做完：Blender 崩溃（EXCEPTION_ACCESS_VIOLATION）") });
    q.add({ agent: "main", title: "a", detail: "b" });
    await q.tick(at(3)); await q.idle();
    expect(runs).toHaveLength(1);
    const { q: q2, runs: runs2 } = setup({ run: async () => R(HER) });
    q2.setSettings({ max_minutes: 5 });
    q2.add({ agent: "main", title: "a", detail: "b" });
    await q2.tick(at(3)); await q2.idle();
    expect(runs2).toHaveLength(1);
  });
});

it("撤销后那一轮还没停稳就点重新排队：先挡一下，停稳了才能排；不会排上又被标成失败", async () => {
  const env = makeRuntime();
  let stopped!: () => void;
  const q = new TaskQueue(path.join(env.root, "s.sqlite"), env.reg, { report: async () => "", run: () => new Promise((_, rej) => { stopped = () => rej(new Error("已取消")); }) } as any);
  const a = q.add({ agent: "main", title: "A", detail: "a" } as any);
  q.runNow(a.id);
  q.cancel(a.id);
  expect(() => q.requeue(a.id)).toThrow(/还没停/);
  stopped(); await q.idle();
  expect(q.requeue(a.id).status).toBe("queued");
});


describe("外部定时派发", () => {
  const clock = (hour: number, minute = 0) => vi.setSystemTime(new Date(2026, 9, 24, hour, minute));
  afterEach(() => { vi.useRealTimers(); });

  function scheduled(hour = 20) {
    vi.useFakeTimers({ toFake: ["Date"] });
    clock(hour);
    const k = setup();
    const { reg, q, root, rt } = k;
    reg.create("codex", { name: "Codex", external: { command: "codex", args: [], cwd: root } as any });
    reg.update("main", { a2a: { allow: ["codex"] } });
    const scope: RunScope = { agentId: "main", sessionKey: "main:webchat:mio", kind: "main", channel: "webchat", purpose: "chat", hop: 0, chain: [], meta: {}, trusted: true };
    const agent = reg.get("main")!;
    const a2a = new A2A(path.join(root, "sys.sqlite"), rt, reg, { enabled: true, maxHops: 3, perPairPerMin: 20 });
    a2a.tasks = q;
    const tool = a2a.tools()(scope, agent).find(t => t.name === "external_task")!;
    const send = async (when: string) => {
      const r: any = await tool.execute("1", { agent: "codex", task: "检查项目", when }, undefined as any);
      return r.content[0].text;
    };
    return { ...k, send, add: taskTools(q, reg)(scope, agent)[0] };
  }

  it("今天 22:30 前不派发，完成后汇报到发起会话", async () => {
    const { send, q, runs, reports } = scheduled();
    expect(JSON.parse(await send("今天 22:30")).run_at).toBe(at(22, 30));
    clock(22, 29);
    expect(await q.tick()).toBeNull();
    expect(runs).toHaveLength(0);
    clock(22, 30);
    await q.tick();
    await q.idle();
    expect(runs[0].agentId).toBe("codex");
    await q.report();
    expect(reports[0]).toMatchObject({ agentId: "main", origin: "webchat:main:webchat:mio", text: expect.stringContaining("做完了") });
  });

  it("夜里执行，八点才汇报", async () => {
    const { send, q, runs, reports } = scheduled(0);
    await send("今晚");
    clock(1);
    await q.tick();
    await q.idle();
    expect(runs).toHaveLength(1);
    expect(await q.report()).toBe(0);
    clock(8);
    await q.report();
    expect(reports).toHaveLength(1);
  });

  it("拒绝错误和过期时间，与 task_add 共用滚动额度，撤销释放预约", async () => {
    const { send, add, q } = scheduled();
    for (const w of ["", "今天 19:00", "25:00", "2027-02-30 10:00", "+oops"]) await send(w);
    expect(q.list()).toHaveLength(0);
    const first = JSON.parse(await send("+20m"));
    expect(first.run_at).toBe(at(20, 20));
    await add.execute("2", { title: "开发", detail: "开发", worker: "codex", when: "+1h" }, undefined as any);
    await send("+2h");
    expect(await send("+30m")).toContain("最多派发 3 条");
    q.cancel(first.id);
    expect(JSON.parse(await send("+30m")).status).toBe("queued");
    expect(JSON.parse(await send("+6h")).status).toBe("queued");
  });

  it("派发前再次检查权限", async () => {
    const { send, reg, q, runs } = scheduled();
    await send("+20m");
    reg.update("main", { a2a: { allow: [] } });
    clock(21);
    await q.tick();
    await q.idle();
    expect(q.list()[0].error).toContain("权限");
    expect(runs).toHaveLength(0);
  });

  it.each([
    { kind: "at" }, { kind: "every", every_secs: 7200 }, { kind: "cron", expr: "0 22 * * *" },
  ] as const)("定时任务 $kind 到期才加入同一队列", async (schedule) => {
    const { root, rt, reg, q } = scheduled();
    const scheduler = new Scheduler(path.join(root, "system.sqlite"), rt, reg, { busy: () => false, deliver: async () => "" });
    scheduler.tasks = q;
    const job = { agent: "main", worker: "codex", name: "检查", message: "检查项目", delivery: "none", schedule: schedule.kind === "at" ? { ...schedule, at: at(22) } : schedule };
    expect(() => scheduler.add({ ...job, untrusted: true })).toThrow();
    scheduler.add(job);
    await scheduler.tick();
    expect(q.list()).toHaveLength(0);
    clock(22);
    await scheduler.tick();
    expect(q.list()).toMatchObject([{ worker: "codex", status: "queued", detail: "检查项目" }]);
  });
});
