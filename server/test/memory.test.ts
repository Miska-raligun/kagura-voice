// M4：记忆的检索、写入、冲刷、索引增量、路径限制
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { makeRuntime } from "./helpers.ts";
import { MemoryIndex, chunkMarkdown, ftsQuery, type Embedder } from "../src/agent/memory.ts";
import { Memories } from "../src/agent/tools/memory.ts";
import { resolveInside } from "../src/agent/paths.ts";
import { DatabaseSync } from "node:sqlite";

function setup(embedder: Embedder | null = null) {
  const env = makeRuntime();
  const mem = new Memories(env.rt, embedder);
  env.rt.addTools(mem.tools());
  env.rt.beforeCompact = (a, k) => mem.flush(a, k);
  const a = env.reg.get("main")!;
  return { ...env, mem, a };
}

describe("关键词检索", () => {
  it("两字中文词、自然语言提问、英文都能搜到；改文件后增量重建", async () => {
    const { mem, a } = setup();
    fs.writeFileSync(path.join(a.workspace, "MEMORY.md"), "# 长期记忆\n\n- 主人喜欢喝无糖乌龙茶，不喜欢香菜\n\n- 猫咪叫团子\n");
    fs.writeFileSync(path.join(a.workspace, "memory", "2026-10-20.md"), "# 2026-10-20\n\n- 主人下周三去杭州出差，记得提醒带 iPhone 充电器\n");
    const idx = mem.of("main");
    expect((await idx.search("香菜"))[0].text).toContain("香菜");
    expect((await idx.search("主人喜欢喝什么茶"))[0].text).toContain("乌龙茶");
    expect((await idx.search("iphone"))[0].path).toBe("memory/2026-10-20.md");
    expect(await idx.search("火星")).toEqual([]);
    // 手改文件（管理 UI 编辑）后马上能搜到，旧内容搜不到
    fs.writeFileSync(path.join(a.workspace, "MEMORY.md"), "- 主人最近改喝咖啡了\n");
    const st = fs.statSync(path.join(a.workspace, "MEMORY.md"));
    fs.utimesSync(path.join(a.workspace, "MEMORY.md"), st.atime, new Date(st.mtimeMs + 5000));
    expect((await idx.search("咖啡"))[0].text).toContain("咖啡");
    expect(await idx.search("香菜")).toEqual([]);
    // 删掉的文件从索引里清掉
    fs.unlinkSync(path.join(a.workspace, "memory", "2026-10-20.md"));
    expect(await idx.search("杭州")).toEqual([]);
  });

  it("切块带行号；查询串拆两字短语", () => {
    const c = chunkMarkdown("# 标题\n\n第一段\n续行\n\n第二段");
    expect(c.map((x) => [x.start, x.end])).toEqual([[1, 1], [3, 4], [6, 6]]);
    expect(ftsQuery("喝茶 ok")).toBe('"喝 茶" OR "ok"');
    expect(ftsQuery("猫")).toBe('"猫"');
  });
});

describe("向量检索", () => {
  it("配了嵌入接口：关键词搜不到的近义说法靠向量找回；嵌入挂了退化为关键词", async () => {
    // 假嵌入：按「茶/饮料」「猫/宠物」两个维度
    let broken = false;
    const emb: Embedder = {
      async embed(ts) {
        if (broken) throw new Error("down");
        return ts.map((t) => Float32Array.from([/茶|饮料|喝/.test(t) ? 1 : 0, /猫|宠物/.test(t) ? 1 : 0, 0.01]));
      },
    };
    const { mem, a } = setup(emb);
    fs.writeFileSync(path.join(a.workspace, "MEMORY.md"), "- 主人爱喝乌龙茶\n\n- 家里的猫叫团子\n");
    const idx = mem.of("main");
    const hits = await idx.search("宠物");
    expect(hits[0].text).toContain("团子");
    expect(hits[0].via).toBe("vector");
    broken = true;
    expect((await idx.search("团子"))[0].via).toBe("keyword");
  });
});

describe("记忆工具", () => {
  it("memory_write 写今天的笔记 / MEMORY.md，之后 memory_search 搜得到", async () => {
    const { rt, fake, a } = setup();
    fake.queue.push({ tool_calls: [{ name: "memory_write", args: { target: "long", text: "主人生日是 3 月 14 日" } }, { name: "memory_write", args: { target: "daily", text: "今天一起看了电影" } }], then: "记住啦" });
    const r = await rt.run({ kind: "main", channel: "device", agentId: "main", sessionKey: "main:main", text: "记住我生日" });
    expect(r.text).toBe("记住啦");
    expect(fs.readFileSync(path.join(a.workspace, "MEMORY.md"), "utf8")).toContain("- 主人生日是 3 月 14 日");
    const daily = fs.readdirSync(path.join(a.workspace, "memory"));
    expect(daily.length).toBe(1);
    fake.queue.push({ tool_calls: [{ name: "memory_search", args: { query: "生日" } }], then: "3 月 14" });
    await rt.run({ kind: "main", channel: "device", agentId: "main", sessionKey: "main:main", text: "我生日哪天" });
    const tr = rt.store("main").history("main:main").map((h) => h.msg as any).filter((m) => m.role === "toolResult").at(-1);
    expect(tr.content[0].text).toContain("3 月 14 日");
  });

  it("memory_get 只能读记忆和人设文件，越界与符号链接都拒绝", async () => {
    const { a } = setup();
    expect(() => Memories.memoryPath(a, "../agent.json")).toThrow();
    expect(Memories.memoryPath(a, "SOUL.md")).toContain("SOUL.md");             // 没加载的人设文件要能现读
    expect(() => Memories.memoryPath(a, "files/x.md")).toThrow();
    expect(() => Memories.memoryPath(a, "memory/../../agent.json")).toThrow();
    expect(Memories.memoryPath(a, "memory/2026-10-01.md")).toContain("memory");
    fs.symlinkSync("/etc", path.join(a.workspace, "files", "etc"));
    expect(() => resolveInside(a.workspace, "files/etc/passwd")).toThrow(/符号链接/);
    expect(() => resolveInside(a.workspace, "/etc/passwd")).toThrow();
  });

  it("其他 agent 的记忆互不可见（按 agent 分库、分 workspace）", async () => {
    const { mem, reg } = setup();
    fs.writeFileSync(path.join(reg.get("mio")!.workspace, "MEMORY.md"), "- 小澪的秘密：喜欢草莓\n");
    expect(await mem.of("main").search("草莓")).toEqual([]);
    expect((await mem.of("mio").search("草莓")).length).toBe(1);
  });
});

describe("压缩前冲刷", () => {
  it("超阈值时先跑一轮只给 memory_write 的冲刷，写进记忆、不进对话历史", async () => {
    const { rt, reg, fake, a } = setup();
    reg.update("main", { compaction: { max_tokens: 20, keep_messages: 2 } });
    const key = "main:main";
    fake.queue.push("好呀好呀好呀好呀好呀好呀");
    await rt.run({ kind: "main", channel: "device", agentId: "main", sessionKey: key, text: "我下个月要搬家到上海了哦哦哦" });
    fake.queue.push("嗯嗯嗯嗯嗯嗯嗯嗯嗯");
    await rt.run({ kind: "main", channel: "device", agentId: "main", sessionKey: key, text: "还要带上猫猫猫猫猫猫" });
    // 第三轮开始前触发：冲刷（memory_write）→ 摘要 → 正常回复
    fake.queue.push({ tool_calls: [{ name: "memory_write", args: { target: "long", text: "主人下个月搬家到上海" } }], then: "NO_REPLY" }, "摘要：主人要搬家", "好的");
    const r = await rt.run({ kind: "main", channel: "device", agentId: "main", sessionKey: key, text: "你记得吗" });
    expect(r.text).toBe("好的");
    expect(fs.readFileSync(path.join(a.workspace, "MEMORY.md"), "utf8")).toContain("搬家到上海");
    expect(fake.calls.map((c) => c.purpose)).toEqual(["chat", "chat", "flush", "compact", "chat"]);
    const hist = rt.store("main").history(key).map((h) => JSON.stringify(h.msg)).join("");
    expect(hist).not.toContain("NO_REPLY");
    expect(rt.store("main").getSession(key)!.summary).toBe("摘要：主人要搬家");
  });
});

describe("自动回忆（长期记忆不整篇注入）", () => {
  it("只挑真正相关的：常见词单独命中不算；每日笔记不参与（分不清是哪天的事）", async () => {
    const { mem, a } = setup();
    fs.writeFileSync(path.join(a.workspace, "MEMORY.md"), "- 主人爱喝无糖乌龙茶\n\n- 今天的事情很多\n\n- 家里的猫叫团子\n");
    const today = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const todayRel = `memory/${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}.md`;
    fs.writeFileSync(path.join(a.workspace, todayRel), "- 下午给乌龙茶续了一壶\n");
    fs.mkdirSync(path.join(a.workspace, "memory"), { recursive: true });
    fs.writeFileSync(path.join(a.workspace, "memory/2026-09-01.md"), "- 主人今天乌龙茶喝多了睡不着\n");
    const idx = mem.of("main");
    const hits = await idx.recall("帮我泡杯乌龙茶吧");
    expect(hits.map((h) => h.text)).toEqual(["- 主人爱喝无糖乌龙茶"]);
    // 旧笔记 agent 自己 memory_search 还查得到
    expect((await idx.search("乌龙茶", 10)).map((h) => h.path)).toContain("memory/2026-09-01.md");
    expect(await idx.recall("今天好累")).toEqual([]);          // 只撞上「今天」一个词
    expect(await idx.recall("嗯嗯")).toEqual([]);             // 太短不搜
  });

  it("每轮自动附上相关记忆：模型看得到，落盘的历史里没有", async () => {
    const { rt, mem, fake, a } = setup();
    rt.recall = async (ag, text) => (await mem.of(ag.id).recall(text)).map((h) => ({ line: `${h.path}：${h.text}`, why: "" }));
    fs.writeFileSync(path.join(a.workspace, "MEMORY.md"), "- 主人爱喝无糖乌龙茶\n");
    fake.queue.push("好的", "嗯");
    await rt.run({ kind: "main", channel: "device", agentId: "main", sessionKey: "main:main", text: "帮我泡杯乌龙茶吧", trusted: true });
    expect(fake.calls.at(-1).full).toContain("[相关记忆");
    expect(fake.calls.at(-1).full).toContain("无糖乌龙茶");
    expect(fake.calls.at(-1).system).not.toContain("无糖乌龙茶");
    expect(JSON.stringify(rt.store("main").history("main:main").map((h) => h.msg))).not.toContain("相关记忆");
    // 陌生人那边不附
    await rt.run({ kind: "chat", channel: "feishu", agentId: "main", sessionKey: "main:feishu:g", text: "帮我泡杯乌龙茶吧", trusted: false });
    expect(fake.calls.at(-1).full).not.toContain("相关记忆");
  });

  it("target=user 写进 USER.md 末尾的自动记录一节：不碰手写部分、不重复、满了改记 MEMORY.md", () => {
    const { mem, a } = setup();
    const f = path.join(a.workspace, "USER.md");
    fs.writeFileSync(f, "# 主人\n叫小明\n");
    const idx = mem.of("main");
    expect(idx.write("user", "女儿叫朵朵")).toBe("USER.md");
    idx.write("user", "女儿叫朵朵");
    idx.write("user", "晚上十一点睡");
    const t = fs.readFileSync(f, "utf8");
    expect(t.startsWith("# 主人\n叫小明\n\n## 自动记录")).toBe(true);
    expect(t.match(/朵朵/g)!.length).toBe(1);
    expect(t.trimEnd().endsWith("- 晚上十一点睡")).toBe(true);
    // 改记别处时说清楚为什么（以前只回「MEMORY.md」，她以为工具说一套做一套）
    expect(idx.write("user", "很长".repeat(800))).toMatch(/^MEMORY\.md（没记进 USER\.md：超过 80 字/);
    // 一条很长的（多半是事情经过 / 进展）不进 USER.md
    expect(idx.write("user", "主人今天下午把客厅的灯换成了智能灯，接进了家里的系统，说以后想让我晚上十点自动调暗，还提到下周要再买两个放卧室和书房，预算大概三百块左右，等双十一打折的时候再下单，到时候提醒一下")).toMatch(/^MEMORY\.md（没记进 USER\.md/);
    // 自动记录一节满了：短的也改记 MEMORY.md，并说是满了、让主人整理
    for (let i = 0; i < 60; i++) idx.write("user", `第${i}条稳定习惯：每天早上七点起床然后喝一杯温水再出门散步半小时`);
    const guitar = "每周日晚上八点半到九点十五一般去上吉他课，这段时间不要推消息也不要提醒";
    expect(idx.write("user", guitar)).toMatch(/^MEMORY\.md（没记进 USER\.md：USER\.md 的「自动记录」已满 1500 字.*管理界面整理/);
    expect(fs.readFileSync(path.join(a.workspace, "MEMORY.md"), "utf8")).toContain(guitar);
  });
});


describe("自动回忆不再随机", () => {
  it("清单每一项单独成块；只命中常用词（主人 / 今天…）的不附；很少见的词中一个就够", async () => {
    expect(chunkMarkdown("# 长期记忆\n- 主人爱喝乌龙茶\n- 家里的猫叫团子\n  它很胖\n1. 下周去杭州").map((c) => [c.start, c.end, c.text]))
      .toEqual([[1, 1, "# 长期记忆"], [2, 2, "- 主人爱喝乌龙茶"], [3, 4, "- 家里的猫叫团子\n  它很胖"], [5, 5, "1. 下周去杭州"]]);
    const { mem, a } = setup();
    fs.writeFileSync(path.join(a.workspace, "MEMORY.md"), "# 长期记忆\n- 主人爱喝无糖乌龙茶\n- 家里的猫叫团子\n- 主人下周去杭州出差\n- 主人今天说想学吉他\n- 主人今天心情不错\n");
    const idx = mem.of("main");
    const r1 = await idx.recall("帮我泡杯乌龙茶吧");
    expect(r1.map((h) => h.text)).toEqual(["- 主人爱喝无糖乌龙茶"]);          // 以前整串五条一起附上
    expect(r1[0].terms).toEqual(["乌龙茶"]);
    expect(await idx.recall("主人今天有点累")).toEqual([]);                    // 只撞上常用词
    expect((await idx.recall("团子在干嘛呢")).map((h) => h.text)).toEqual(["- 家里的猫叫团子"]);
  });
});

describe("long 不收流水", () => {
  it("带时刻 / 日期、「今天…」「刚才…」开头的改记今天的笔记；以后还成立的照常进 MEMORY.md；开头的「- 」去掉、多行用「；」接", async () => {
    const { looksLikeLog } = await import("../src/agent/memory.ts");
    for (const t of ["22:14 heartbeat 无事", "- 23:59 memory 文件名整理", "10-31 跑了股票早报", "今天主人去了医院", "刚才查到三首歌", "[heartbeat] 一切正常"]) expect(looksLikeLog(t.replace(/^- /, ""))).toBe(true);
    for (const t of ["主人晚上十一点睡", "早报推送最长 2.4MB", "今天起主人改喝咖啡", "项目代码在 D:\\\\work", "16:9 的屏幕更合适"]) expect(looksLikeLog(t)).toBe(false);
    const { mem, a } = setup();
    const idx = mem.of("main");
    const where = idx.write("long", "- - 22:14 heartbeat 无事发生");
    expect(where).toMatch(/^memory\/\d{4}-\d{2}-\d{2}\.md（这条像当天发生的事/);
    expect(fs.existsSync(path.join(a.workspace, "MEMORY.md")) ? fs.readFileSync(path.join(a.workspace, "MEMORY.md"), "utf8") : "").not.toContain("22:14");
    expect(idx.write("long", "- 主人的项目代码在 D 盘\n- 改完要跑测试")).toBe("MEMORY.md");
    expect(fs.readFileSync(path.join(a.workspace, "MEMORY.md"), "utf8")).toContain("- 主人的项目代码在 D 盘；改完要跑测试\n");
  });
});

describe("自动回忆：按词切、借前文、名次合并、使用反馈、评测", () => {
  const MEM = "# 长期记忆\n- 主人爱喝无糖乌龙茶\n- 家里的猫叫团子，三岁，有点胖\n- 打印机是拓竹 P2S，放在书房〔又：3D 打印机〕\n- 主人的妈妈生日是 3 月 5 日〔又：母亲、老妈〕\n- 每周五晚上和朋友打羽毛球\n";

  it("按词切：不切出跨词的假词；词典里没有的名字拼回来；词 + 单字连上", async () => {
    const { recallTerms } = await import("../src/agent/memory.ts");
    expect(recallTerms("主人今天要去超市买牛奶")).toEqual(expect.arrayContaining(["超市", "牛奶"]));
    expect(recallTerms("主人今天要去超市买牛奶")).not.toContain("人今");
    expect(recallTerms("团子今天吃药了吗")).toContain("团子");
    expect(recallTerms("你记得打印机的访问码吗")).toEqual(expect.arrayContaining(["打印机", "访问"]));
  });

  it("别称（整理时补的〔又：…〕）让换了说法的问题也能命中", async () => {
    const { mem, a } = setup();
    fs.writeFileSync(path.join(a.workspace, "MEMORY.md"), MEM);
    const idx = mem.of("main");
    expect((await idx.recall("我老妈哪天过生日来着")).map((h) => h.text)).toEqual(["- 主人的妈妈生日是 3 月 5 日〔又：母亲、老妈〕"]);
  });

  it("追问本身没有内容词：借前文检索；这句话自己有内容就不借", async () => {
    const { mem, a } = setup();
    fs.writeFileSync(path.join(a.workspace, "MEMORY.md"), MEM);
    const idx = mem.of("main");
    expect(await idx.recall("那它几岁了呀")).toEqual([]);
    expect((await idx.recall("那它几岁了呀", { context: "团子最近怎么样 团子挺好的，在睡觉" })).map((h) => h.text)).toEqual(["- 家里的猫叫团子，三岁，有点胖"]);
    // 这句话自己说的是乌龙茶：前文里的团子不该混进来
    expect((await idx.recall("帮我泡杯乌龙茶吧", { context: "团子最近怎么样" })).map((h) => h.text)).toEqual(["- 主人爱喝无糖乌龙茶"]);
  });

  it("向量：按名次合并，靠「比平均高多少」判相关——不同嵌入模型余弦普遍偏高也不会什么都附", async () => {
    // 假嵌入：所有句子的余弦都在 0.8 上下（有的嵌入模型就是这样），只有说羽毛球的明显更高
    const vec = (t: string) => { const v = new Float32Array(8).fill(1); if (/羽毛球|运动|锻炼/.test(t)) v[0] = 6; v[1] = (t.length % 5) * 0.3; return v; };
    const { mem, a } = setup({ embed: async (ts) => ts.map(vec) });
    fs.writeFileSync(path.join(a.workspace, "MEMORY.md"), MEM + "- 喜欢看科幻电影\n- 不吃香菜\n- 早上七点起床\n");
    const idx = mem.of("main");
    const hits = await idx.recall("最近想多锻炼一下身体");
    expect(hits.map((h) => h.text)).toEqual(["- 每周五晚上和朋友打羽毛球"]);
    expect(hits[0].vecZ).toBeGreaterThan(2.5);
    expect(await idx.recall("随便聊聊天气怎么样")).toEqual([]);              // 余弦都是 0.8 多，可没有一条比平均突出
  });

  it("使用反馈：附上却从没用上的条目攒够次数后要更强的匹配；回复里用到了就算用上", async () => {
    const { mem, a } = setup();
    fs.writeFileSync(path.join(a.workspace, "MEMORY.md"), MEM);
    const idx = mem.of("main");
    const { STALE_RECALLS } = await import("../src/agent/memory.ts");
    const tea = "- 主人爱喝无糖乌龙茶";
    // 回复里说到了「无糖」（主人没提）：算用上
    idx.noteRecalled([tea]);
    expect(idx.noteUsed([tea], "帮我泡杯乌龙茶", "好，给你泡无糖乌龙茶。")).toBe(1);
    // 团子那条：附了很多次，回复从来没提到
    const cat = "- 家里的猫叫团子，三岁，有点胖";
    for (let i = 0; i < STALE_RECALLS; i++) { idx.noteRecalled([cat]); idx.noteUsed([cat], "团子呢", "不知道哦。"); }
    expect(await idx.recall("团子呢在哪")).toEqual([]);                         // 只中一个词，不够了
    expect((await idx.recall("家里的团子三岁了吧")).map((h) => h.text)).toEqual([cat]);   // 中得多还是附
    const st = idx.recallStats();
    expect(st.stale.map((s) => s.text)).toEqual([cat]);
    expect(st.used).toBe(1);
  });

  it("评测：用例跑一遍给出召回率和「不该附的没乱附」；从会话里挖出她自己去搜记忆的那几轮", async () => {
    const { mem, a, rt } = setup();
    fs.writeFileSync(path.join(a.workspace, "MEMORY.md"), MEM);
    const { saveCases, loadCases, runCases, mineCandidates } = await import("../src/agent/recall-eval.ts");
    saveCases(a.dir, [{ q: "我老妈生日是哪天", expect: "3 月 5 日" }, { q: "帮我泡杯乌龙茶", expect: "乌龙茶" }, { q: "今天有点累", expect: "" }, { q: "书房那台机器", expect: "P2S" }]);
    expect(loadCases(a.dir)).toHaveLength(4);
    const r = await runCases(mem.of("main"), loadCases(a.dir));
    expect(r.summary).toMatchObject({ total: 4, quiet: 1 });
    expect(r.results.find((x) => x.q === "我老妈生日是哪天")!.ok).toBe(true);
    // 挖候选：主人问了一句，她自己调了 memory_search
    const store = rt.store("main");
    store.touchSession("main:main", "main", "webchat");
    store.append("main:main", [
      { role: "user", content: [{ type: "text", text: "[时间 10:00]" }, { type: "text", text: "上次说的那家餐厅叫什么" }], timestamp: 1 } as any,
      { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "memory_search", arguments: { query: "餐厅" } }], kctx: { recall: { hits: [] } }, timestamp: 2 } as any,
      { role: "toolResult", toolCallId: "c1", toolName: "memory_search", content: [{ type: "text", text: "无" }], timestamp: 3 } as any,
      { role: "assistant", content: [{ type: "text", text: "没找到呢" }], timestamp: 4 } as any,
      { role: "user", content: [{ type: "text", text: "[heartbeat] 看看有什么事" }], timestamp: 5 } as any,
    ]);
    const c = mineCandidates(store);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ q: "上次说的那家餐厅叫什么", searched: ["餐厅"], attached: [] });
  });
});

it("等查询向量的时候记忆文件变了、索引重建过：跳过没了的那段，不抛错", async () => {
  const { reg } = makeRuntime();
  const a = reg.get("main")!;
  fs.writeFileSync(path.join(a.workspace, "MEMORY.md"), "- 家里的猫叫团子\n");
  let asked!: () => void, answer!: () => void;
  const waiting = new Promise<void>((r) => (asked = r)), gate = new Promise<void>((r) => (answer = r));
  const idx = new MemoryIndex(a, new DatabaseSync(":memory:"), { embed: async (t: string[]) => { if (t[0] === "团子在哪") { asked(); await gate; } return t.map(() => Float32Array.from([1, 0])); } } as any);
  await idx.sync();
  const p = idx.search("团子在哪");
  await waiting;
  idx.write("long", "主人买了新车"); await idx.sync();
  answer();
  expect(Array.isArray(await p)).toBe(true);
});
