// 直播接收端：真 TCP 连接，字节怎么切都不能错位；坏帧跳过、断开后不影响下一条。握手 / token / 超大帧在契约测试里
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import net from "node:net";
import { MAX_FRAME_BYTES, StreamHub } from "../src/stream.ts";

let hub: StreamHub, seen: string[], port: number, socks: net.Socket[];
beforeEach(async () => {
  seen = []; socks = [];
  // 假编码：帧内容原样当 JPEG；"坏" 开头的当尺寸对不上
  hub = new StreamHub((raw) => { const s = raw.toString(); seen.push(s); return s.startsWith("坏") ? null : raw; }, "tok");
  expect(await hub.start(0)).toBe(true);
  port = (hub as any).server.address().port;
});
afterEach(() => { for (const s of socks) s.destroy(); hub.close(); });

const frame = (s: string) => { const b = Buffer.from(s), l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
const hello = (dev = "cam") => Buffer.from(`KAGURA_STREAM v1 ${dev} tok\n`);
async function open() {
  const s = net.connect(port, "127.0.0.1");
  s.setNoDelay(true); s.on("error", () => {}); socks.push(s);
  await new Promise<void>((r) => s.once("connect", () => r()));
  return s;
}
const until = (f: () => boolean) => vi.waitFor(() => { if (!f()) throw new Error("还没到"); }, { timeout: 3000, interval: 5 });
const closed = (s: net.Socket) => new Promise<void>((r) => { s.resume(); if (s.destroyed) r(); else s.once("close", () => r()); });

describe("StreamHub", () => {
  it("握手行和前几帧粘在同一个包里：剩下的字节接着当帧解析，不错位", async () => {
    (await open()).write(Buffer.concat([hello(), frame("第一帧"), frame("第二帧\n带换行"), frame("第三帧").subarray(0, 6)]));
    await until(() => seen.length === 2);
    expect(seen).toEqual(["第一帧", "第二帧\n带换行"]);
    expect(hub.latest("cam")!.jpeg!.toString()).toBe("第二帧\n带换行");
  });

  it("一个字节一个字节到也能拼出完整的帧", async () => {
    // 直接喂给连接处理函数：真 TCP 会把小包合并，控制不了怎么切
    const { EventEmitter } = await import("node:events");
    const c: any = Object.assign(new EventEmitter(), { setTimeout() {}, destroy() { c.gone = true; }, remoteAddress: "x" });
    (hub as any).handle(c);
    for (const b of Buffer.concat([hello(), frame("甲"), frame("乙乙"), Buffer.alloc(4)])) c.emit("data", Buffer.from([b]));
    expect(seen).toEqual(["甲", "乙乙"]);
    expect(c.gone).toBe(true);                    // 长度 0 = 正常结束
    c.emit("close");
  });

  it("解不出来的帧跳过，不断流，也不顶掉上一张好的", async () => {
    const s = await open();
    s.write(Buffer.concat([hello(), frame("好1"), frame("坏"), frame("坏")]));
    await until(() => seen.length === 3);
    expect(hub.latest("cam")).toMatchObject({ seq: 1, frames: 1 });
    expect(hub.latest("cam")!.jpeg!.toString()).toBe("好1");
    s.write(frame("好2"));
    await until(() => hub.latest("cam")!.seq === 2);
    expect(hub.stats("cam")).toMatchObject({ live: true, frames: 2 });
  });

  it("最大尺寸的帧收得下；要求停止后（drop）下一帧到来时断开，不再复活", async () => {
    const s = await open();
    s.write(Buffer.concat([hello(), frame("x".repeat(MAX_FRAME_BYTES))]));
    await until(() => hub.latest("cam")?.size === MAX_FRAME_BYTES);
    hub.drop("cam");
    s.write(frame("又来"));
    await closed(s);
    expect(hub.stats("cam")).toMatchObject({ live: false, frames: 0 });
  });

  it("一直不发换行的连接：超过握手长度就断开", async () => {
    const s = await open();
    s.write("A".repeat(300));
    await closed(s);
    expect(seen).toEqual([]);
  });
});
