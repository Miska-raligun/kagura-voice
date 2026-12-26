// 连打印机用的极简 MQTT 客户端：TCP 怎么切包都不能丢消息、错位；出错和断线要说得清、只报一次
import { afterEach, describe, it, expect, vi } from "vitest";
import { Duplex } from "node:stream";
import { MqttLite, type MqttLiteOpts } from "../src/printer/mqttlite.ts";

/** 假连接：记下客户端写出来的包，feed 喂对方发来的字节 */
class Wire extends Duplex {
  out: Buffer[] = [];
  _read() {}
  _write(b: Buffer, _e: any, cb: () => void) { this.out.push(b); cb(); }
  feed(b: Buffer) { this.emit("data", b); }
}
function client(o: Partial<MqttLiteOpts> = {}) {
  const w = new Wire(), got: [string, string][] = [], closed: [string, number | undefined][] = [];
  let up = 0;
  const c = new MqttLite(w, { clientId: "k", onConnect: () => { up++; }, onMessage: (t, p) => got.push([t, p.toString()]), onClose: (e, code) => closed.push([e, code]), ...o });
  return { w, c, got, closed, up: () => up };
}
const CONNACK = Buffer.from([0x20, 2, 0, 0]);
function publish(topic: string, body: string, qos = 0, id = 7) {
  const t = Buffer.from(topic), b = Buffer.from(body), len: number[] = [];
  let n = 2 + t.length + (qos ? 2 : 0) + b.length;
  do { let d = n % 128; n = Math.floor(n / 128); if (n) d |= 0x80; len.push(d); } while (n);
  return Buffer.concat([Buffer.from([0x30 | (qos << 1), ...len, t.length >> 8, t.length & 255]), t, ...(qos ? [Buffer.from([id >> 8, id & 255])] : []), b]);
}
afterEach(() => { vi.useRealTimers(); });

describe("MqttLite 收包", () => {
  const big = JSON.stringify({ print: "层".repeat(6000) });        // 长度字段要 3 个字节
  const all = Buffer.concat([CONNACK, publish("a/report", "1"), publish("a/报告", big), publish("b", "")]);
  const want = [["a/report", "1"], ["a/报告", big], ["b", ""]];

  it("几个包粘在一起到、拆成很碎的小块到，收到的消息都一样", () => {
    for (const step of [all.length, 1, 3, 1000]) {
      const x = client();
      for (let i = 0; i < all.length; i += step) x.w.feed(all.subarray(i, i + step));
      expect(x.up(), `每次 ${step} 字节`).toBe(1);
      expect(x.got, `每次 ${step} 字节`).toEqual(want);
      expect(x.closed).toEqual([]);
      x.c.close();
    }
  });

  it("qos 1 的消息：正文不带包编号，并按原编号回执", () => {
    const x = client();
    x.w.feed(CONNACK);
    x.w.feed(publish("t", "正文", 1, 0x1234));
    expect(x.got).toEqual([["t", "正文"]]);
    expect(x.w.out.at(-1)).toEqual(Buffer.from([0x40, 2, 0x12, 0x34]));
    x.c.close();
  });

  it("长度字段不合法 / 包体残缺：断开并报错，只报一次，不往外抛", () => {
    for (const junk of [Buffer.from([0x30, 0xff, 0xff, 0xff, 0xff, 0x01]), Buffer.from([0x30, 1, 0])]) {
      const x = client();
      x.w.feed(CONNACK);
      x.w.feed(junk);
      x.w.emit("close");
      expect(x.closed).toHaveLength(1);
      expect(x.closed[0][0]).toMatch(/解析出错/);
      expect(x.w.destroyed).toBe(true);
    }
  });
});

describe("MqttLite 连接", () => {
  it("密码不对：带返回码报出来，不算连上", () => {
    const x = client({ username: "bblp", password: "错的" });
    x.w.feed(Buffer.from([0x20, 2, 0, 4]));
    expect(x.closed).toEqual([["用户名或密码不对", 4]]);
    expect(x.up()).toBe(0);
    expect(x.c.connected).toBe(false);
  });

  it("连上后闲着会发 PING；对方 1.5 倍保活时间没动静就当断了", () => {
    vi.useFakeTimers();
    const x = client({ keepalive: 10 });
    x.w.feed(CONNACK);
    vi.advanceTimersByTime(8_000);
    expect(x.w.out.some((b) => b.equals(Buffer.from([0xc0, 0])))).toBe(true);
    expect(x.closed).toEqual([]);
    vi.advanceTimersByTime(12_000);
    expect(x.closed).toEqual([["太久没有回应", undefined]]);
  });

  it("主动断开：不回调 onClose，之后再发也不写到连接上", () => {
    const x = client();
    x.w.feed(CONNACK);
    x.c.close();
    const n = x.w.out.length;
    x.c.publish("t", "x");
    x.w.emit("close");
    expect(x.w.out).toHaveLength(n);
    expect(x.closed).toEqual([]);
  });
});
