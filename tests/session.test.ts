import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { makeRuntime, result, tmp } from "./helpers.ts";

describe("forgiving", () => {
  test("missing awaits are resolved in arguments and in the result", async () => {
    const rt = await makeRuntime();
    const f = join(tmp(), "f");
    const r = await rt.run(`await fs.write("${f}", fs.read("package.json")); return { list: ["${f}"].map((p) => fs.exists(p)) }`, 5000);
    expect(result(r.text)).toEqual({ list: [true] });
    expect(readFileSync(f, "utf8")).toContain("code-mode-mcp");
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
