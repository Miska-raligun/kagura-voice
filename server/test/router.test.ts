import { expect, it } from "vitest";
import { Req, Router, json } from "../src/http/router.ts";

const call = async (r: Router, url: string, method = "GET") => { const x = await r.dispatch(new Req({ url, method, headers: {}, socket: {} } as any, Buffer.alloc(0))); return [x.status, JSON.parse(String(x.body))]; };
it("<名字*> 的参数里可以有 /；普通参数不行（免得带出 ../）", async () => {
  const r = new Router();
  r.add("GET", "/s/<id>/k/<key*>", (q) => json(q.params)).add("GET", "/s/<id>/k/<key*>/live", (q) => json({ live: q.params.key })).add("GET", "/f/<name>", (q) => json(q.params));
  expect(await call(r, "/s/a/k/qq%3A%E7%BE%A4%2F1%7C%2525")).toEqual([200, { id: "a", key: "qq:群/1|%25" }]);
  expect(await call(r, "/s/a/k/x%2Fy/live")).toEqual([200, { live: "x/y" }]);
  expect((await call(r, "/f/..%2Fetc"))[0]).toBe(404);
  expect((await call(r, "/s/a/k/x", "POST"))[0]).toBe(405);
});
