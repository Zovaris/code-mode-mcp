import { expect, test } from "bun:test";
import { join } from "node:path";
import { createMcp } from "../src/mcp.ts";
import { makeRuntime, result, tmp, writeTree } from "./helpers.ts";

const fixture = (f: string) => ({ command: process.execPath, args: [join(import.meta.dir, "fixtures", f)] });
const home = tmp();
writeTree(home, {
  "servers.json": JSON.stringify({ echo: fixture("echo-server.ts"), "paged-one": fixture("paged-server.ts"), dead: { command: "code-mode-missing" } }),
  "scripts/undo-all.js": "// @description Rollback everything\nreturn 1;\n",
});

test("search ranks tools of all servers and scripts, on every page, and says which server failed", async () => {
  const rt = await makeRuntime({ home });
  const lines = result((await rt.run('return search("rollback release")', 15000)).text).split("\n");
  expect(lines[0]).toStartWith('mcp["paged-one"].rollback_release() // Undo');
  expect(lines.join("\n")).toContain("scripts.run: undo-all");
  expect(lines.at(-1)).toContain("dead could not be searched");
  expect(result((await rt.run('return tools.search("echo", { limit: 1 })', 15000)).text)).toStartWith("mcp.echo.echo(text: string");
  expect(result((await rt.run('return tools.echo.echo({ text: "a" })', 15000)).text)).toEqual({ echoed: "a" });
  await rt.closeAll();
});

test("an error with structured content is still an error", async () => {
  const rt = await makeRuntime({ home });
  const r = await rt.run('return mcp["paged-one"].list_hosts()', 15000);
  expect(r.isError).toBe(true);
  expect(r.text).toContain("deploy is locked");
  await rt.closeAll();
});

test("a server is described by servers.json, or by what its tools are about", async () => {
  const cacheDir = tmp();
  const cfg = { a: { ...fixture("paged-server.ts"), description: "Mine" }, b: fixture("paged-server.ts") };
  const { mcp, about, closeAll } = createMcp(cfg, { version: "test", cacheDir });
  expect([about("a"), about("b")]).toEqual(["Mine", ""]);
  await mcp.docs("b");
  expect(about("b")).toBe("release, host");
  await closeAll();
});
