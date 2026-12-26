// 消息整形：落盘前去掉系统附的块、图片换引用、续写合并、上下文超长的判断
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripRecall, stripImages, mergeContinued, truncatedMsg, plainOf, RECALL_TAG, TURN_NOTE_TAG, IMAGE_REF_RE } from "../src/agent/messages.ts";
import { OVERFLOW_RE, repairHistory, pruneToolResults, TOOL_RESULT_MAX_CHARS } from "../src/agent/context.ts";
import { tmpdir } from "./helpers.ts";

const t = (text: string) => ({ type: "text", text });
const u = (...c: any[]) => ({ role: "user", content: c, timestamp: 0 }) as any;
const a = (stopReason: string, ...c: any[]) => ({ role: "assistant", stopReason, content: c, usage: { input: 1, output: 2, totalTokens: 3, cost: { total: 0.5 } } }) as any;
const call = (id: string) => ({ type: "toolCall", id, name: "x", arguments: {} });

describe("落盘前的整形", () => {
  it("系统附的回忆 / 备注去掉，主人的话、时间、图片都留着", () => {
    const m = stripRecall(u(t("[时间] 周五"), t(`${RECALL_TAG}\n- 旧事`), t(`${TURN_NOTE_TAG}\n后台`), { type: "image", data: "", mimeType: "image/png" }, t("我说的话"))) as any;
    expect(m.content.map((c: any) => c.text ?? c.type)).toEqual(["[时间] 周五", "image", "我说的话"]);
    expect(plainOf(m)).toBe("我说的话");
  });

  it("图片存进工作目录、记录里只留引用，内容一字节不差；没有工作目录就退回占位，不把 base64 写进库", () => {
    const ws = tmpdir("img"), data = Buffer.from([1, 2, 3, 250]);
    const src = u({ type: "image", data: data.toString("base64"), mimeType: "image/png" }, t("看"));
    const ref = (stripImages(src, ws) as any).content[0].text;
    expect(fs.readFileSync(path.join(ws, IMAGE_REF_RE.exec(ref)![1]))).toEqual(data);
    expect((stripImages(src) as any).content[0]).toEqual(t("[图片]"));
  });
});

describe("被输出上限截断的回复接着写", () => {
  it("两次续写并成一条：文字按顺序接上、用量相加、催的那句不留", () => {
    const k = { ...u(t("接着写")), kcont: true };
    const out = mergeContinued([u(t("讲个故事")), a("length", t("从前")), k, a("length", t("有座")), k, a("stop", t("山"))] as any) as any[];
    expect(out.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(out[1].content.map((c: any) => c.text).join("")).toBe("从前有座山");
    expect(out[1].stopReason).toBe("stop");
    expect(out[1].usage).toMatchObject({ input: 3, output: 6, cost: { total: 1.5 } });
  });
  it("接上的那条又调了工具：不并，工具调用不能丢", () => {
    const out = mergeContinued([u(t("查")), a("length", t("我")), { ...u(t("接着写")), kcont: true }, a("toolUse", t("去查"), call("c1"))] as any) as any[];
    expect(out).toHaveLength(4);
    expect(out[3].content.at(-1).id).toBe("c1");
    expect(out[2].kcont).toBeUndefined();
  });
  it("工具参数写到一半被截断的不算能接着写", () => {
    expect(truncatedMsg(a("length", t("半句")))).toBe(true);
    expect(truncatedMsg(a("length", t("我查"), call("c1")))).toBe(false);
    expect(truncatedMsg(a("length", t("  ")))).toBe(false);
    expect(truncatedMsg(a("stop", t("说完了")))).toBe(false);
  });
});

describe("上下文修整", () => {
  it("只有调用没有结果的整条空了就不发；说过的话留着；配对的不动", () => {
    const ok = [u(t("查")), a("toolUse", call("c1")), { role: "toolResult", toolCallId: "c1", content: [t("r")] }] as any[];
    const out = repairHistory([...ok, a("toolUse", call("c2")), a("toolUse", t("我再查查"), call("c3"))] as any) as any[];
    expect(out).toHaveLength(4);
    expect(out.slice(0, 3)).toEqual(ok);
    expect(out[3].content).toEqual([t("我再查查")]);
  });
  it("截短的工具结果：有 read_ref 时留下能读回原文的编号", () => {
    const m = { role: "toolResult", toolCallId: "c9", content: [t("字".repeat(TOOL_RESULT_MAX_CHARS + 1))] };
    expect(pruneToolResults([u(t("查")), m] as any, Infinity, true)[1]).toMatchObject({ content: [{ text: expect.stringContaining("ref=tool:c9") }] });
    expect(JSON.stringify(pruneToolResults([u(t("查")), m] as any))).not.toContain("read_ref");
  });
  it("各家「上下文超长」都认得；额度、密钥、网络这类错误不能误判（会白白压掉历史）", () => {
    for (const s of ["This model's maximum context length is 8192 tokens", "prompt is too long: 210000 tokens > 200000 maximum", "context_length_exceeded",
      "Range of input length should be [1, 30720]", "输入内容超长"]) expect(OVERFLOW_RE.test(s), s).toBe(true);
    for (const s of ["invalid api key", "429 rate limit exceeded", "余额不足", "fetch failed", "exceeded your current quota, please check your plan", "Internal server error"])
      expect(OVERFLOW_RE.test(s), s).toBe(false);
  });
});
