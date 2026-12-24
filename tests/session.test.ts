import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { makeRuntime, result, tmp } from "./helpers.ts";

describe("shared values", () => {
  test("state lives between runs; vars also survive the server", async () => {
    const rt = await makeRuntime();
    await rt.run('state.items = [1, 2]; await vars.set("region", "eu")', 5000);
    expect(result((await rt.run('return [state.items, await vars.get("region"), await vars.get("no", 5)]', 5000)).text)).toEqual([[1, 2], "eu", 5]);
    const other = await makeRuntime({ home: rt.home });
    expect(result((await other.run('return [state.items ?? null, await vars.get("region")]', 5000)).text)).toEqual([null, "eu"]);
  });
});

describe("forgiving", () => {
  test("missing awaits are resolved in arguments and in the result", async () => {
    const rt = await makeRuntime();
    const f = join(tmp(), "f");
    const r = await rt.run(`await fs.write("${f}", fs.read("package.json")); return { list: ["${f}"].map((p) => fs.exists(p)) }`, 5000);
    expect(result(r.text)).toEqual({ list: [true] });
    expect(readFileSync(f, "utf8")).toContain("code-mode-mcp");
  });

  test("fetch works and stops with the script", async () => {
    const server = Bun.serve({ port: 0, fetch: async (req) => {
      if (req.url.endsWith("/slow")) await Bun.sleep(3000);
      return Response.json({ method: req.method, body: await req.text() }, { status: 201 });
    } });
    const rt = await makeRuntime();
    const r = await rt.run(`const r = await fetch("${server.url}", { method: "POST", body: "hi" }); return [r.status, await r.json()]`, 5000);
    expect(result(r.text)).toEqual([201, { method: "POST", body: "hi" }]);
    const t0 = Date.now();
    expect((await rt.run(`return (await fetch("${server.url}slow")).status`, 200)).text).toContain("timeout after 200ms");
    expect(Date.now() - t0).toBeLessThan(1500);
    server.stop(true);
  });
});

test("closing the server kills the processes of a running script", async () => {
  const dir = tmp();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dir, "../src/index.ts")],
    env: { ...(process.env as Record<string, string>), CODE_MODE_HOME: dir, HOME: dir },
  });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  const call = client.callTool({ name: "run_script", arguments: { code: `await sh("touch ${dir}/started; sleep 1; touch ${dir}/late")` } }).catch(() => {});
  while (!existsSync(join(dir, "started"))) await Bun.sleep(20);
  process.kill(transport.pid ?? 0, "SIGTERM");
  await call;
  await Bun.sleep(1200);
  expect(existsSync(join(dir, "late"))).toBe(false);
});
