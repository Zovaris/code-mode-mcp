import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { makeRuntime, result, tmp, writeTree } from "./helpers.ts";

const run = async (code: string, ms = 5000) => (await (await makeRuntime()).run(code, ms)).text;

test("values JSON would empty are shown", async () => {
  expect(result(await run('const a = { n: 1n }; a.me = a; return { s: new Set([1]), m: new Map([["k", new Set(["v"])]]), e: await Promise.allSettled([Promise.reject(new Error("why"))]), a, b: new Uint8Array(3), d: new Date(0), h: new Headers({ x: "1" }) }')))
    .toEqual({ s: [1], m: { k: ["v"] }, e: [{ status: "rejected", reason: { name: "Error", message: "why" } }], a: { n: "1", me: "[circular]" }, b: "[3 bytes of binary data]", d: "1970-01-01T00:00:00.000Z", h: { x: "1" } });
  expect(await run('return new Response("x")')).toContain("not read: use await response.json()");
  const same = await run("const o = { a: 1 }; return [o, o]");
  expect(result(same)).toEqual([{ a: 1 }, { a: 1 }]);
});

test("a call left without await is reported", async () => {
  const text = await run(`fs.write("${tmp()}/x", "y"); return "ok"`);
  expect(text).toMatch(/--- warnings ---\nfs\.write\(.*\) was cancelled: the script returned without awaiting it/);
  expect(await run(`await fs.write("${tmp()}/x", "y"); return "ok"`)).not.toContain("warnings");
});

test("a failed call without await is reported", () => {
  const home = tmp();
  const r = spawnSync(process.execPath, [join(import.meta.dir, "../src/index.ts"), "eval", 'fs.read("/nope/x"); await sleep(100); return "ok"'], {
    encoding: "utf8", env: { ...process.env, CODE_MODE_HOME: home, HOME: home },
  });
  expect(r.stdout).toMatch(/ok\n--- warnings ---\na call that was not awaited failed: ENOENT/);
});

test("a default limit that cut the list is reported", async () => {
  const dir = tmp();
  writeTree(dir, { hits: "hit\n".repeat(10_001), ...Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`f${i}`, ""])) });
  const text = await run(`return [(await fs.glob("*", { cwd: "${dir}" })).length, (await grep("hit", { path: "${dir}" })).length]`);
  expect(text).toContain("[1501,10000]");
  expect(text).toContain("grep returned the first 10000 of 10001");
  expect(await run(`return (await grep("hit", { path: "${dir}", limit: 5 })).length`)).not.toContain("warnings");
});

test("after a failure, what already ran is listed", async () => {
  const f = `${tmp()}/x`;
  const text = await run(`await fs.write("${f}", "y"); await fs.read("${f}"); await sh("sleep 5")`, 300);
  expect(text).toContain("--- already ran (do not repeat blindly) ---\nfs.write(");
  expect(text).toContain('sh("sleep 5") (did not finish; it may have had effect)');
  expect(text).not.toContain("fs.read(");
});

test("errors point at the line of the script", async () => {
  expect(await run("const a = 1;\n\nnull.x;")).toContain("at script.js:3:");
  expect(await run("const a = 1;\nconst b = ;\nreturn a")).toContain("script.js:2\nconst b = ;");
});

test("unknown options are refused", async () => {
  expect(await run('return grep("x", { include: "*.ts" })')).toContain("grep: unknown option include. Options: path, glob,");
});
