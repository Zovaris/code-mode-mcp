import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { makeRuntime, result, tmp } from "./helpers.ts";

const idOf = (text: string) => text.match(/resume: "(\w+)"/)?.[1] ?? "";
const linesOf = (f: string) => readFileSync(f, "utf8").trim().split("\n");

describe("resume", () => {
  test("after a timeout, finished calls are not repeated", async () => {
    const rt = await makeRuntime();
    const log = join(tmp(), "log");
    const code = `const out = []; for (const i of [1,2,3]) { out.push((await sh("echo " + i + " | tee -a ${log}")).stdout.trim()); if (i === 2) await sleep(args.wait); } return out`;
    const r = await rt.run(code, 400, { wait: 5000 });
    expect(r.isError).toBe(true);
    const again = await rt.run(undefined, 5000, { wait: 0 }, { resume: idOf(r.text) });
    expect(result(again.text.replace(/\(resumed.*\n/, ""))).toEqual(["1", "2", "3"]);
    expect(again.text).toContain("resumed: 2 finished calls");
    expect(linesOf(log)).toEqual(["1", "2", "3"]);
  });

  test("a fixed script keeps the work of the broken one", async () => {
    const rt = await makeRuntime();
    const log = join(tmp(), "log");
    const first = `const r = await sh("echo x >> ${log}; echo 7");`;
    const r = await rt.run(`${first} return r.nope.trim()`, 5000);
    const fixed = await rt.run(`${first} return r.stdout.trim()`, 5000, undefined, { resume: idOf(r.text) });
    expect(fixed.isError).toBe(false);
    expect(fixed.text).toContain("\n7\n");
    expect(linesOf(log)).toEqual(["x"]);
  });

  test("a read before a write gives what it gave the first time", async () => {
    const rt = await makeRuntime();
    const f = join(tmp(), "f");
    const r = await rt.run(`await fs.write("${f}", "a"); const t = await fs.read("${f}"); await fs.write("${f}", t + "b"); throw new Error("x")`, 5000);
    await rt.run(`await fs.write("${f}", "a"); const t = await fs.read("${f}"); await fs.write("${f}", t + "b"); return 1`, 5000, undefined, { resume: idOf(r.text) });
    expect(readFileSync(f, "utf8")).toBe("ab");
  });

  test("a call cut halfway is not repeated unless asked", async () => {
    const rt = await makeRuntime();
    const log = join(tmp(), "log");
    const r = await rt.run(`await sh("echo x >> ${log}; sleep 1"); return "ok"`, 300);
    const refused = await rt.run(undefined, 5000, undefined, { resume: idOf(r.text) });
    expect(refused.text).toContain("was interrupted halfway");
    expect(linesOf(log)).toEqual(["x"]);
    const rerun = await rt.run(undefined, 5000, undefined, { resume: idOf(refused.text), rerun: true });
    expect(rerun.isError).toBe(false);
    expect(linesOf(log)).toEqual(["x", "x"]);
  });

  test("the record is private and disappears when the run ends well", async () => {
    const rt = await makeRuntime();
    const dir = join(rt.home, ".cache/runs");
    const r = await rt.run('await sh("true"); throw new Error("x")', 5000);
    expect(statSync(join(dir, `${idOf(r.text)}.jsonl`)).mode & 0o777).toBe(0o600);
    await rt.run('await sh("true"); return 1', 5000, undefined, { resume: idOf(r.text) });
    expect(readdirSync(dir)).toEqual([]);
    expect((await rt.run(undefined, 5000, undefined, { resume: "last" })).text).toContain('no unfinished run "last"');
  });

  for (const signal of ["SIGKILL", "SIGTERM"] as const) {
    test(`survives the server: ${signal}, then a new one resumes`, async () => {
      const home = tmp();
      const log = join(tmp(), "log");
      const connect = async () => {
        const transport = new StdioClientTransport({
          command: process.execPath,
          args: [join(import.meta.dir, "../src/index.ts")],
          env: { ...(process.env as Record<string, string>), CODE_MODE_HOME: home, HOME: home },
        });
        const client = new Client({ name: "test", version: "1" });
        await client.connect(transport);
        return { client, transport };
      };
      const one = await connect();
      const code = `await sh("echo a >> ${log}"); await sleep(1500); await sh("echo b >> ${log}"); return "all done"`;
      const call = one.client.callTool({ name: "run_script", arguments: { code } }).catch(() => {});
      while (!existsSync(log)) await Bun.sleep(20);
      await Bun.sleep(200);
      process.kill(one.transport.pid ?? 0, signal);
      await call;
      await Bun.sleep(200);
      const two = await connect();
      const r: any = await two.client.callTool({ name: "run_script", arguments: { resume: "last" } });
      expect(r.content[0].text).toContain("all done");
      expect(linesOf(log)).toEqual(["a", "b"]);
      await two.client.close();
    }, 15000);
  }
});
