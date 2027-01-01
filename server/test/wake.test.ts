import { expect, it } from "vitest";
import { WakeRun } from "../src/agent/wake.ts";

const result = (text = "收到", id = "event") => ({_meta: {"kagura.dev/wakeReply": {id, text}}});
it.each(["", "  ", "no_reply。", "HEARTBEAT_OK!"])("复用首个成功候选 %j", final => {
  const w = new WakeRun("example", "event");
  w.begin("example","reply")(result());
  w.begin("example","reply")({...result("重复"),isError:true});
  w.begin("example","other")(result("第二句"));
  expect(w.choose(final)).toBe("收到");
  expect(w.calls.map(c=>c.status)).toEqual(["candidate","error","candidate"]);
});
it("正文优先，禁止投递时不兜底", () => {
  const w = new WakeRun("example", "event");
  w.begin("example","reply")(result());
  expect(w.choose(" 正文 ")).toBe("正文");
  expect(w.choose("", true)).toBe("");
});
it("不串用其他运行、事件和服务，不推断成功", () => {
  const w = new WakeRun("example", "event");
  new WakeRun("example","event").begin("example","reply")(result());
  for (const r of [undefined, {}, {...result(),isError:true}, result("旧","old"), {structuredContent:{text:"私密"}}])
    w.begin("example","reply")(r);
  w.begin("other","reply")(result());
  for (const text of ["NO_REPLY", " ", "例".repeat(1001), "a\nb"]) w.begin("example","reply")(result(text));
  expect(w.choose("")).toBe("");
  const legacy = new WakeRun("example");
  legacy.begin("example","reply")(result());
  expect(legacy.choose("")).toBe("");
});
