import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "./helpers.ts";
import { clampRange, compose, locate, makeNote, parsePatch, parseText, RESULT_INTRO } from "../admin-ui/notes.ts";

// 用真的 git 出改动，和 external/git.ts 的 patch 同样的参数
function diff(before: string, after: string) {
  const dir = tmpdir("notes"), git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q");
  fs.writeFileSync(path.join(dir, "f"), before); git("add", "-A"); git("commit", "-qm", "1");
  fs.writeFileSync(path.join(dir, "f"), after);
  return parsePatch(git("diff", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv", "HEAD", "--", "f"));
}
const nums = (n: number) => Array.from({ length: n }, (_, i) => `line${i + 1}`);
const edit = (n: number, m: Record<number, string>) => nums(n).map((l, i) => m[i + 1] ?? l).join("\n") + "\n";
const base = nums(40).join("\n") + "\n";
const idx = (ls: ReturnType<typeof parsePatch>, t: string) => ls.findIndex((l) => l.text === t);

describe("看改动时逐行写意见", () => {
  it("行号和文件里的对得上（几段改动都是）", () => {
    const after = edit(40, { 5: "five\nfive-b", 30: "thirty" }), ls = diff(base, after), now = after.split("\n"), old = base.split("\n");
    for (const l of ls) {
      if (l.now !== undefined) expect(now[l.now - 1]).toBe(l.text.slice(1));
      if (l.old !== undefined) expect(old[l.old - 1]).toBe(l.text.slice(1));
    }
    expect(ls.find((l) => l.text === "+thirty")?.now).toBe(31);
  });
  it("删掉「-- 注释」、加上「++ 开头」的行不当成文件头，照样能写意见", () => {
    const ls = diff("-- 注释\nb\n", "++ x\nb\n");
    expect(ls.find((l) => l.text === "--- 注释")).toMatchObject({ kind: "d", old: 1 });
    expect(ls.find((l) => l.text === "+++ x")).toMatchObject({ kind: "a", now: 1 });
  });
  it("末尾没有换行、被截断的改动不会把后面的数错", () => {
    const ls = diff("a\nb", "a\nc");
    expect(ls.filter((l) => l.kind === "n").length).toBe(2);
    expect(ls.find((l) => l.text === "+c")?.now).toBe(2);
    expect(parsePatch("@@ -1,9 +1,9 @@\n a\n…（太长，后面的没显示）").at(-1)).toEqual({ text: "…（太长，后面的没显示）", kind: "h", hunk: 0 });
  });
  it("选区不跨段", () => {
    const ls = diff(base, edit(40, { 5: "five", 30: "thirty" })), a = idx(ls, "+five"), b = idx(ls, "+thirty");
    const [x, y] = clampRange(ls, a, b);
    expect(x).toBe(a); expect(ls[y].hunk).toBe(ls[a].hunk); expect(ls[y + 1].kind).toBe("k");
    const [u, v] = clampRange(ls, b, a);
    expect(v).toBe(b); expect(ls[u - 1].kind).toBe("k");
  });
  it("前面又加了几行：意见跟着那段代码走；代码改没了就说找不到，不钉到别的行上", () => {
    const v1 = diff(base, edit(40, { 20: "twenty" })), i = idx(v1, "+twenty"), n = makeNote("1", "f", v1, [i, i], "改");
    expect(n.now).toEqual([20, 20]);
    const v2 = diff(base, edit(40, { 2: "x\ny\nz", 20: "twenty" })), at = locate(v2, n)!;
    expect(v2[at[0]]).toMatchObject({ text: "+twenty", now: 22 });
    expect(locate(diff(base, edit(40, { 20: "二十" })), n)).toBeNull();
  });
  it("有好几处一模一样的，取离原来最近的", () => {
    const ls = diff(base, edit(40, { 5: "same", 20: "same", 35: "same" })), i = ls.findIndex((l) => l.now === 20 && l.kind === "a");
    expect(locate(ls, makeNote("1", "f", ls, [i, i], "改"))).toEqual([i, i]);
  });
  it("拼成一条消息：按文件和行号排，带代码；删掉的行说明是原来的行号；长的截短", () => {
    const ls = diff(base, edit(40, { 3: "three", 10: nums(20).map((l) => `new-${l}`).join("\n") }));
    const del = idx(ls, "-line3"), add = idx(ls, "+three"), many = idx(ls, "+new-line1");
    const t = compose([makeNote("c", "z.ts", ls, [add, add], "z 的"), makeNote("d", "z.ts", ls, [idx(ls, "-line10") - 1, idx(ls, "-line10") + 1], "混着的"), makeNote("b", "a.ts", ls, [many, many + 19], "太长了"), makeNote("a", "a.ts", ls, [del, del], " 别删 ")], "跑一下测试");
    expect(t.match(/^\d\. .*/gm)).toEqual(["1. a.ts 原来的第 3 行（你删掉的）", "2. a.ts 第 10–29 行", "3. z.ts 第 3 行", "4. z.ts 第 9–10 行（连同你删掉的）"]);
    expect(t).toContain("| -line3\n意见：别删");
    expect(t).toContain("…（还有 8 行）"); expect(t).not.toContain("new-line13");
    expect(t).toContain("另外：跑一下测试");
  });
  it("她的回复也能按行批注；内容像改动也不当改动解析", () => {
    const ls = parseText("标题\n\n- 一条\n@@ -1 +1 @@"), n = makeNote("1", "你的回复", ls, [2, 2], "展开");
    expect(ls.map((l) => l.now)).toEqual([1, 2, 3, 4]);
    expect(compose([n], "", RESULT_INTRO)).toContain("1. 你的回复 第 3 行\n| - 一条\n意见：展开");
  });
});
