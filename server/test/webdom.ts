// 网页端测试用的最小 DOM：够 web/*.html 里的脚本和管理界面（Preact）跑起来。不排版、不解析 HTML
import fs from "node:fs";
import vm from "node:vm";

export class El {
  [k: string]: any;
  nodeType = 1; parentNode: El | null = null; childNodes: El[] = []; namespaceURI = "http://www.w3.org/1999/xhtml";
  attributes: { name: string; value: string }[] = []; style: any = { setProperty() {}, cssText: "" }; dataset: Record<string, string> = {};
  value = ""; checked = false; disabled = false; hidden = false; open = false; src = ""; href = ""; scrollTop = 0; scrollHeight = 0; clientHeight = 0;
  onclick: any = null; private on = new Map<string, Set<any>>(); private cls = new Set<string>(); private byId = new Map<string, El>();
  constructor(public localName = "div", public data = "") {}
  get tagName() { return this.localName.toUpperCase(); }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
  get firstChild(): El | null { return this.childNodes[0] ?? null; }
  get lastChild(): El | null { return this.childNodes.at(-1) ?? null; }
  get nextSibling(): El | null { const s = this.parentNode?.childNodes; return s ? s[s.indexOf(this) + 1] ?? null : null; }
  get className() { return [...this.cls].join(" "); }
  set className(v: string) { this.cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
  classList = {
    add: (...c: string[]) => c.forEach((x) => this.cls.add(x)), remove: (...c: string[]) => c.forEach((x) => this.cls.delete(x)), contains: (c: string) => this.cls.has(c),
    toggle: (c: string, f = !this.cls.has(c)) => { if (f) this.cls.add(c); else this.cls.delete(c); return f; },
  };
  get textContent(): string { return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(v: any) { if (this.nodeType === 3) this.data = String(v); else this.childNodes = v === "" ? [] : [Object.assign(new El("#text", String(v)), { nodeType: 3, parentNode: this })]; }
  get innerHTML() { return this.textContent; }
  set innerHTML(v: string) { this.textContent = v; }
  insertBefore(n: El, at: El | null) { n.parentNode?.removeChild(n); const i = at ? this.childNodes.indexOf(at) : -1; this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, n); n.parentNode = this; return n; }
  appendChild(n: El) { return this.insertBefore(n, null); }
  append(...n: El[]) { n.forEach((x) => this.appendChild(x)); }
  removeChild(n: El) { this.childNodes = this.childNodes.filter((x) => x !== n); n.parentNode = null; return n; }
  remove() { this.parentNode?.removeChild(this); }
  setAttribute(k: string, v: any) { if (k === "class") this.className = v; else { this.removeAttribute(k); this.attributes.push({ name: k, value: String(v) }); } }
  removeAttribute(k: string) { this.attributes = this.attributes.filter((a) => a.name !== k); }
  getAttribute(k: string) { return this.attributes.find((a) => a.name === k)?.value ?? null; }
  addEventListener(t: string, f: any) { if (!this.on.has(t)) this.on.set(t, new Set()); this.on.get(t)!.add(f); }
  removeEventListener(t: string, f: any) { this.on.get(t)?.delete(f); }
  /** 触发事件（类型不分大小写：Preact 对不认识的事件保留原来的大小写） */
  fire(type: string, props: any = {}) {
    const e = { target: this, preventDefault() {}, stopPropagation() {}, ...props };
    for (const [t, fs] of this.on) if (t.toLowerCase() === type.toLowerCase()) for (const f of [...fs]) f.call(this, { ...e, type: t });
    this[`on${type}`]?.(e);
  }
  click() { this.fire("click"); }
  scrollTo() {}
  /** 按选择器原文记着：同一个选择器总给同一个元素（网页脚本测试用） */
  querySelector(sel: string): El { if (!this.byId.has(sel)) this.byId.set(sel, new El()); return this.byId.get(sel)!; }
  querySelectorAll(): El[] { return []; }
  getElementById(id: string) { return this.querySelector(`#${id}`); }
  createElement(t: string) { return new El(t); }
  createElementNS(_: string, t: string) { return new El(t); }
  createTextNode(t: string) { return Object.assign(new El("#text", String(t)), { nodeType: 3 }); }
  /** 里面所有元素（含自己） */
  all(): El[] { return [this, ...this.children.flatMap((c) => c.all())]; }
}

/** 载入 web/ 下的一个页面、跑它的脚本。el(id) 取元素，run(代码) 在页面里执行 */
export function openPage(file: string, fetch: (url: string, opts: any) => Promise<any>, extra: Record<string, any> = {}) {
  const html = fs.readFileSync(new URL(`../../web/${file}`, import.meta.url), "utf8");
  const doc: any = Object.assign(new El("document"), { body: new El("body"), documentElement: new El("html"), hidden: false });
  const win = new El("window"), store = new Map<string, string>(), sources: any[] = [];
  const ctx: any = vm.createContext({
    document: doc, console, URL, Blob, Response, TextDecoder, TextEncoder, atob, btoa, history: { replaceState() {} }, location: { hash: "", pathname: "/" }, navigator: { userAgent: "" },
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) },
    // 每次现取：测试里会换成假时钟
    setTimeout: (...a: any[]) => (globalThis.setTimeout as any)(...a), clearTimeout: (t: any) => globalThis.clearTimeout(t),
    setInterval: (...a: any[]) => (globalThis.setInterval as any)(...a), clearInterval: (t: any) => globalThis.clearInterval(t),
    addEventListener: win.addEventListener.bind(win), fetch: (u: string, o: any = {}) => fetch(String(u), o),
    Image: class { naturalWidth = 10; naturalHeight = 10; onerror: any; onload: any; set src(_: string) { queueMicrotask(() => this.onerror?.()); } async decode() { if (extra.badImage) throw new Error("解不开"); } },
    EventSource: class { onopen: any; onerror: any; readyState = 1; close() { this.readyState = 2; } addEventListener() {} constructor(public url: string) { sources.push(this); } },
    IntersectionObserver: class { observe() {} disconnect() {} },
    ...extra,
  });
  ctx.window = ctx;
  vm.runInContext(/<script>([\s\S]*)<\/script>/.exec(html)![1], ctx);
  return { doc, el: (id: string) => doc.getElementById(id) as El, run: (code: string) => vm.runInContext(code, ctx), sources };
}
