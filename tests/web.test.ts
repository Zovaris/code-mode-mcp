import { afterAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decode, Page } from "../src/web.ts";
import { makeRuntime, result } from "./helpers.ts";

const html = `<title>Shop</title><script>var x = "Razer in code"</script><div id=main><p>First<p>Buy <b>Raz</b>er mice today, and <a href="/k">keyboards</a><ul><li>one<li>two</ul></div><table><tr><td>Razer<td>9</table>`;
const seen: Record<string, string | null>[] = [];
const other = Bun.serve({ port: 0, fetch: (req) => {
  seen.push({ key: req.headers.get("x-api-key"), auth: req.headers.get("authorization") });
  return Response.json({ moved: true });
} });
const site = Bun.serve({ port: 0, fetch: async (req) => {
  const { pathname, search } = new URL(req.url);
  if (pathname === "/away") return Response.redirect(other.url.href, 302);
  if (pathname === "/spa") return new Response('<div id=root></div><script src=/a.js></script>', { headers: { "content-type": "text/html" } });
  if (pathname === "/echo") return Response.json({ method: req.method, search, key: req.headers.get("x-api-key"), tenant: req.headers.get("x-tenant"), body: await req.text() }, { status: 422, headers: { "x-request-id": "r1", "x-noise": "n" } });
  return new Response(html, { headers: { "content-type": "text/html" } });
} });
afterAll(() => { site.stop(true); other.stop(true); });
const at = (p: string) => `${site.url.href.slice(0, -1)}${p}`;

describe("page", () => {
  const page = new Page(html, "https://shop.test/a/");
  test("find gives the smallest elements with the text, across inline tags, never code", () => {
    const hits = page.find("razer");
    expect([...hits]).toEqual([{ selector: "p:nth-of-type(2)", text: "Buy Razer mice today, and keyboards" }, { selector: expect.any(String), text: "Razer" }]);
    for (const h of hits) expect(page.all(h.selector)).toHaveLength(1);
    expect(page.find("razer", { within: "table" })).toHaveLength(1);
    expect([...page.find("logitech")]).toEqual([]);
    expect(page.find(/mice (\w+)/, { around: 0 })[0]?.text).toBe("…mice today…");
  });
  test("all, text and markdown", () => {
    expect(page.all("a")[0]).toMatchObject({ text: "keyboards", attrs: { href: "https://shop.test/k" } });
    expect(page.text({ selector: "#main" })).toBe("First\n\nBuy Razer mice today, and keyboards\n\n- one\n- two");
    expect(page.text({ selector: "p:nth-of-type(2)", markdown: true })).toBe("Buy **Raz**er mice today, and [keyboards](https://shop.test/k)");
    expect(() => page.all("a[")).toThrow("bad CSS selector");
  });
  test("old encodings are read", () => {
    const bytes = Buffer.from('<meta charset="windows-1252">caf\xe9', "latin1");
    expect(decode(bytes)).toEndWith("café");
    expect(decode(Buffer.from("caf\xe9", "latin1"), "text/html; charset=iso-8859-1")).toBe("café");
  });
});

test("a script asks if a page mentions something", async () => {
  const rt = await makeRuntime();
  const ask = (p: string, w: string) => rt.run(`const p = await web.page("${at(p)}"); const h = p.find("${w}"); return h.length ? h[0].selector : false`, 5000);
  expect(result((await ask("/", "razer")).text)).toBe("p:nth-of-type(2)");
  expect(result((await ask("/", "logitech")).text)).toBe(false);
  expect((await ask("/spa", "razer")).text).toContain("probably drawn by JavaScript");
  expect(result((await rt.run(`return web.page("${at("/")}")`, 5000)).text)).toMatchObject({ status: 200, title: "Shop" });
});

test("api: shared variables and secrets in headers, and the secret never comes back", async () => {
  process.env.CM_TEST_KEY = "s3cr3t-value";
  const rt = await makeRuntime();
  const call = `const r = await web.api("${at("/echo")}", { query: { a: 1 }, json: { n: 1 }, headers: { "x-api-key": "\${env:CM_TEST_KEY}", "x-tenant": "\${var:tenant}" } });`;
  expect((await rt.run(`${call} return r`, 5000)).text).toContain('shared variable "tenant" is not set');
  await rt.run('await vars.set("tenant", "acme")', 5000);
  const ok = await rt.run(`${call} console.log(r.body.key.length); return r`, 5000);
  expect(ok.text).toContain("--- logs ---\n12\n");
  expect(ok.text).toContain('"status":422');
  expect(ok.text).toContain('"key":"[secret]","tenant":"acme","body":"{\\"n\\":1}"');
  expect(ok.text).toContain('"x-request-id":"r1"');
  expect(ok.text).not.toContain("x-noise");
  const failed = await rt.run(`${call} throw new Error(r.body.key)`, 5000);
  expect(failed.text).toContain("Error: [secret]");
  delete process.env.CM_TEST_KEY;
});

test("api: expect fails with the reason", async () => {
  const rt = await makeRuntime();
  expect((await rt.run(`return web.api("${at("/echo?t=1")}", { expect: 200 })`, 5000)).text).toContain(`GET ${at("/echo")}: expected status 200 (status 422,`);
  expect((await rt.run(`return web.api("${at("/echo")}", { expect: (r) => r.body.id ? true : "no id" })`, 5000)).text).toContain(": no id (status 422");
});

test("custom headers do not follow a redirect to another site", async () => {
  const rt = await makeRuntime();
  await rt.run(`return web.api("${at("/away")}", { headers: { "x-api-key": "k", authorization: "Bearer b" } })`, 5000);
  expect(seen.at(-1)).toEqual({ key: null, auth: null });
});

test("page lists work with and without await", async () => {
  const rt = await makeRuntime();
  const run = async (code: string) => result((await rt.run(`const p = await web.page("${at("/")}"); ${code}`, 5000)).text);
  expect(await run('return p.all("a").map((a) => a.text)')).toEqual(["keyboards"]);
  expect(await run('return p.all("a").then((l) => l.slice(0, 1).map((a) => a.text))')).toEqual(["keyboards"]);
  expect(await run('const l = await p.find("mice"); return { n: l.length, all: p.all("li").length, l: p.find("mice") }')).toMatchObject({ n: 1, all: 2, l: [{ text: expect.any(String) }] });
  expect(await run('return p.all("li")')).toHaveLength(2);
});
