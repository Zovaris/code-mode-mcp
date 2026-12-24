import { compile, selectAll } from "css-select";
import type { AnyNode, Document, Element } from "domhandler";
import { isTag, isText } from "domhandler";
import { parse } from "parse5";
import { adapter } from "parse5-htmlparser2-tree-adapter";
import { callable, known, warn } from "./call.ts";
import { currentSignal } from "./context.ts";
import { expand } from "./mcp.ts";

const MAX_BODY = 5_000_000;
const HIDDEN = new Set(["script", "style", "noscript", "template", "svg", "iframe"]);
const BLOCK = new Set("address article aside blockquote body dd div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr html li main nav ol p pre section table tbody thead tr ul".split(" "));

// ---------- secrets ----------
// Values that came from ${env:} and ${cmd:} never go back to the model.
const secrets = new Set<string>();
export function redact(text: string): string {
  let out = text;
  for (const s of secrets) out = out.replaceAll(s, "[secret]").replaceAll(JSON.stringify(s).slice(1, -1), "[secret]");
  return out;
}

function fill(value: string, vars: Record<string, unknown>): string {
  return value.replace(/\$\{(\w+):([^}]+)\}/g, (all, kind, name) => {
    if (kind === "var") {
      if (!Object.hasOwn(vars, name)) throw new Error(`shared variable "${name}" is not set: await vars.set("${name}", value)`);
      return String(vars[name]);
    }
    const v = expand(all);
    if (kind !== "env" && kind !== "cmd") return all;
    if (v.length >= 6) secrets.add(v);
    return v;
  });
}

// ---------- request ----------
export type ApiOpts = {
  method?: string;
  headers?: Record<string, string>;
  query?: Record<string, unknown>;
  json?: unknown;
  body?: string;
  timeout?: number;
  expect?: number | number[] | ((r: ApiResult) => unknown);
};
export type ApiResult = { ok: boolean; status: number; ms: number; url: string; headers: Record<string, string>; body: any };
type Raw = { status: number; url: string; ms: number; headers: Record<string, string>; body: string; cut: boolean };
type Ask = Pick<ApiOpts, "method" | "headers" | "body" | "timeout">;

// Address without its query or password: enough to know which request it was.
const short = (url: string) => {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url.split("?")[0] ?? "";
  }
};

function createRequest(allVars: () => Promise<Record<string, unknown>>) {
  // Recorded with the ${...} still in place, so no secret reaches the disk.
  return callable("web", async (address: string, o: Ask): Promise<Raw> => {
    const vars = await allVars();
    const signals = [AbortSignal.timeout(o.timeout ?? 30_000), currentSignal()].filter((s) => !!s) as AbortSignal[];
    let url = fill(address, vars);
    let method = (o.method ?? "GET").toUpperCase();
    let body = o.body;
    let headers = Object.fromEntries(Object.entries(o.headers ?? {}).map(([k, v]) => [k, fill(String(v), vars)]));
    const t0 = performance.now();
    try {
      for (let hop = 0; ; hop++) {
        const res = await globalThis.fetch(url, {
          method, body, redirect: "manual", signal: AbortSignal.any(signals),
          headers: { "user-agent": "Mozilla/5.0 (compatible; code-mode)", ...headers },
        });
        const to = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
        if (to) {
          await res.body?.cancel();
          if (hop >= 10) throw new Error("too many redirects");
          const next = new URL(to, url);
          // Runtimes drop Authorization here but keep x-api-key and the like. Other sites get none of ours.
          if (next.origin !== new URL(url).origin) headers = {};
          if (res.status === 303 || (res.status < 303 && method === "POST")) {
            method = "GET";
            body = undefined;
            headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^content-/i.test(k)));
          }
          url = next.href;
          continue;
        }
        const chunks: Uint8Array[] = [];
        let size = 0;
        const reader = res.body?.getReader();
        while (reader && size <= MAX_BODY) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          size += value.length;
        }
        const cut = size > MAX_BODY;
        if (cut) await reader?.cancel();
        return {
          status: res.status, url, ms: Math.round(performance.now() - t0), headers: Object.fromEntries(res.headers),
          body: Buffer.concat(chunks).subarray(0, MAX_BODY).toString("base64"), cut,
        };
      }
    } catch (e: any) {
      if (currentSignal()?.aborted) throw e;
      const why = e?.name === "TimeoutError" ? `no answer in ${o.timeout ?? 30_000}ms` : [e?.message, e?.cause?.message].filter(Boolean).join(": ");
      throw new Error(redact(`${method} ${short(url)}: ${why}`));
    }
  }, (_url, o) => (/^(get|head)$/i.test(o.method ?? "GET") ? "read" : "once"));
}

// Order browsers use: byte order mark, header, <meta>, and UTF-8 if nothing says otherwise.
export function decode(bytes: Uint8Array, type = ""): string {
  const head = Buffer.from(bytes.subarray(0, 2048)).toString("latin1");
  const bom = head.startsWith("\xff\xfe") ? "utf-16le" : head.startsWith("\xfe\xff") ? "utf-16be" : head.startsWith("\xef\xbb\xbf") ? "utf-8" : undefined;
  const name = bom ?? type.match(/charset=["']?([\w-]+)/i)?.[1] ?? head.match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(name as "utf-8").decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

// ---------- page ----------
// The rest of the API is async, so models write both page.all(css).slice(3) and page.all(css).then(...).
// A list that can also be awaited accepts the two.
type Listed<T> = T[] & PromiseLike<T[]>;
function listed<T>(items: T[]): Listed<T> {
  const then: PromiseLike<T[]>["then"] = (ok, fail) => Promise.resolve([...items]).then(ok, fail);
  return Object.defineProperty([...items], "then", { value: then, enumerable: false }) as Listed<T>;
}

export type Hit = { selector: string; text: string };
const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const kids = (n: AnyNode): AnyNode[] => ("children" in n ? (n.children as AnyNode[]) : []);

function words(n: AnyNode): string {
  if (isText(n)) return n.data;
  if (isTag(n)) {
    if (HIDDEN.has(n.name)) return "";
    if (n.name === "br") return " ";
    const inner = kids(n).map(words).join("");
    return BLOCK.has(n.name) || n.name === "td" || n.name === "th" ? ` ${inner} ` : inner;
  }
  return kids(n).map(words).join("");
}

function render(n: AnyNode, md: boolean, base: string, pre = false): string {
  if (isText(n)) return pre ? n.data : n.data.replace(/\s+/g, " ");
  if (!isTag(n)) return kids(n).map((k) => render(k, md, base, pre)).join("");
  if (HIDDEN.has(n.name) || n.name === "head") return "";
  if (n.name === "br") return "\n";
  if (n.name === "img") return md && n.attribs.alt ? `[image: ${n.attribs.alt}]` : "";
  const inner = kids(n).map((k) => render(k, md, base, pre || n.name === "pre")).join("");
  if (n.name === "td" || n.name === "th") return `${squash(inner)} | `;
  if (n.name === "li") return `\n- ${inner.trim()}`;
  if (n.name === "tr") return `\n${inner.trim()}`;
  if (md && inner.trim()) {
    const level = n.name.match(/^h([1-6])$/)?.[1];
    if (level) return `\n\n${"#".repeat(Number(level))} ${squash(inner)}\n\n`;
    if (n.name === "a" && n.attribs.href) return `[${squash(inner)}](${absolute(n.attribs.href, base)})`;
    if (n.name === "strong" || n.name === "b") return `**${inner.trim()}**`;
    if (n.name === "pre") return `\n\n\`\`\`\n${inner.trimEnd()}\n\`\`\`\n\n`;
    if (n.name === "code" && !pre) return `\`${inner}\``;
  }
  return BLOCK.has(n.name) ? `\n\n${inner}\n\n` : inner;
}
const tidy = (s: string) => s.replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+(?=\S)/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

function absolute(href: string, base: string) {
  try {
    return new URL(href, base).href;
  } catch {
    return href;
  }
}

export class Page {
  readonly info: { status: number; url: string; title: string; warning?: string };
  #doc: Document;

  constructor(html: string, url: string, status = 200) {
    this.#doc = parse(html, { treeAdapter: adapter }) as unknown as Document;
    const title = squash(words(this.#select("title")[0] ?? this.#doc).slice(0, 200));
    this.info = { status, url, title: this.#select("title").length ? title : "" };
    const visible = squash(words(this.#select("body")[0] ?? this.#doc)).length;
    if (visible < 30 && this.#select("script").length) {
      this.info.warning = `almost no text (${visible} characters): this page is probably drawn by JavaScript, which is not run here, so not finding something proves nothing`;
    }
  }

  toJSON() {
    return this.info;
  }

  #select(css: string, limit = Number.POSITIVE_INFINITY): Element[] {
    try {
      compile(css);
    } catch (e: any) {
      throw new Error(`bad CSS selector "${css}": ${e?.message ?? e}`);
    }
    return (selectAll(css, this.#doc as any) as unknown as Element[]).slice(0, limit);
  }

  // Shortest path that gives this element only: from an id when there is one, else from as low as possible.
  #selector(el: Element): string {
    const parts: string[] = [];
    for (let n: Element | null = el; n; n = n.parent && isTag(n.parent) ? n.parent : null) {
      const id = n.attribs.id;
      const byId = id && (/^[A-Za-z_][\w-]*$/.test(id) ? `#${id}` : `[id=${JSON.stringify(id)}]`);
      if (byId && !/[\n\\]/.test(id) && this.#select(byId, 2).length === 1) return [byId, ...parts].join(" > ");
      const node: Element = n;
      const same = n.parent ? kids(n.parent).filter((k): k is Element => isTag(k) && k.name === node.name) : [n];
      parts.unshift(same.length > 1 ? `${n.name}:nth-of-type(${same.indexOf(n) + 1})` : n.name);
      const path = parts.join(" > ");
      if (this.#select(path, 2).length === 1) return path;
    }
    return parts.join(" > ");
  }

  // Where the page says it: the smallest elements that hold the text, even when it is split by inline tags.
  find(what: string | RegExp, o: { within?: string; around?: number; limit?: number } = {}): Listed<Hit> {
    known("page.find", o, ["within", "around", "limit"]);
    const re = what instanceof RegExp ? new RegExp(what.source, what.flags.replace(/[gy]/g, "")) : new RegExp(squash(String(what)).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const { limit = 10, around = 200 } = o;
    const hits: Hit[] = [];
    const seen = new Set<Element>();
    const visit = (n: AnyNode): boolean => {
      if (hits.length >= limit || (isTag(n) && (HIDDEN.has(n.name) || seen.has(n)))) return false;
      const text = squash(words(n));
      const m = re.exec(text);
      if (!m) return false;
      const deeper = kids(n).filter((k) => !isText(k)).map(visit).some(Boolean);
      if (deeper || !isTag(n) || hits.length >= limit) return deeper;
      seen.add(n);
      const from = Math.max(0, m.index - Math.floor(around / 2));
      const to = Math.min(text.length, m.index + m[0].length + Math.ceil(around / 2));
      hits.push({ selector: this.#selector(n), text: `${from ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}` });
      return true;
    };
    for (const root of o.within ? this.#select(o.within) : [this.#doc]) visit(root as AnyNode);
    if (!hits.length && this.info.warning) warn(`${short(this.info.url)}: ${this.info.warning}`);
    return listed(hits);
  }

  all(css: string, o: { limit?: number } = {}): Listed<Hit & { attrs: Record<string, string> }> {
    known("page.all", o, ["limit"]);
    const found = this.#select(css);
    const limit = o.limit ?? 50;
    if (o.limit === undefined && found.length > limit) warn(`page.all returned the first ${limit} of ${found.length}; pass {limit} for more`);
    if (!found.length && this.info.warning) warn(`${short(this.info.url)}: ${this.info.warning}`);
    return listed(found.slice(0, limit).map((el) => ({
      selector: this.#selector(el),
      text: squash(words(el)).slice(0, 500),
      attrs: Object.fromEntries(Object.entries(el.attribs).map(([k, v]) => [k, k === "href" || k === "src" ? absolute(v, this.info.url) : v])),
    })));
  }

  text(o: { selector?: string; markdown?: boolean; max?: number } = {}): string {
    known("page.text", o, ["selector", "markdown", "max"]);
    const roots = o.selector ? this.#select(o.selector) : [this.#doc];
    const all = tidy(roots.map((r) => render(r as AnyNode, !!o.markdown, this.info.url)).join("\n\n"));
    const max = o.max ?? 5000;
    return all.length > max ? `${all.slice(0, max)}\n…[${all.length - max} more characters; pass {max} or a {selector}]` : all;
  }
}

// ---------- api ----------
const USEFUL = /^(content-type|location|retry-after|etag|.*request-id|.*ratelimit.*|.*rate-limit.*)$/i;

export function createWeb(allVars: () => Promise<Record<string, unknown>>) {
  const request = createRequest(allVars);
  return {
    async page(url: string, o: { headers?: Record<string, string>; timeout?: number } = {}): Promise<Page> {
      known("web.page", o, ["headers", "timeout"]);
      const r = await request(await url, { headers: { accept: "text/html,*/*;q=0.8", ...o.headers }, timeout: o.timeout });
      const type = r.headers["content-type"] ?? "text/html";
      if (!/html|xml|text\/plain/i.test(type)) throw new Error(`${short(r.url)} is ${type}, not a page: use web.api`);
      if (r.cut) warn(`${short(r.url)} was cut at ${MAX_BODY / 1e6} MB`);
      if (r.status >= 400) warn(`${short(r.url)} answered ${r.status}`);
      return new Page(decode(Buffer.from(r.body, "base64"), type), r.url, r.status);
    },

    // An error status is an answer, not an exception; expect turns what you do not want into one.
    async api(url: string, o: ApiOpts = {}): Promise<ApiResult> {
      known("web.api", o, ["method", "headers", "query", "json", "body", "timeout", "expect"]);
      const query = Object.entries(o.query ?? {}).filter(([, v]) => v !== undefined && v !== null);
      let to = String(await url);
      if (query.length) to += (to.includes("?") ? "&" : "?") + new URLSearchParams(query.map(([k, v]): [string, string] => [k, String(v)]));
      const json = o.json === undefined ? undefined : JSON.stringify(await o.json);
      const method = o.method ?? (json !== undefined || o.body !== undefined ? "POST" : "GET");
      const r = await request(to, {
        method, body: json ?? o.body, timeout: o.timeout,
        headers: { accept: "application/json, */*;q=0.8", ...(json === undefined ? {} : { "content-type": "application/json" }), ...o.headers },
      });
      const type = r.headers["content-type"] ?? "";
      const bytes = Buffer.from(r.body, "base64");
      let body: any = null;
      if (bytes.length && /^(image|audio|video|font)\/|octet-stream|pdf|zip/i.test(type) && !type.includes("svg")) body = `[${type}, ${bytes.length} bytes]`;
      else if (bytes.length) {
        body = decode(bytes, type);
        try {
          body = JSON.parse(body);
        } catch {} // not JSON: stays text
      }
      if (r.cut) warn(`${short(r.url)} was cut at ${MAX_BODY / 1e6} MB`);
      const out: ApiResult = {
        ok: r.status >= 200 && r.status < 300, status: r.status, ms: r.ms, url: r.url,
        headers: Object.fromEntries(Object.entries(r.headers).filter(([k]) => USEFUL.test(k))), body,
      };
      if (o.expect !== undefined) {
        const e = o.expect;
        const verdict = typeof e === "function" ? await e(out) : [e].flat().includes(out.status) || `expected status ${[e].flat().join(" or ")}`;
        if (verdict !== true) {
          const seen = typeof body === "string" ? body : JSON.stringify(body);
          throw new Error(`${method} ${short(out.url)}: ${typeof verdict === "string" ? verdict : "expect was not met"} (status ${out.status}, ${out.ms}ms) ${String(seen).slice(0, 500)}`);
        }
      }
      return out;
    },
  };
}
