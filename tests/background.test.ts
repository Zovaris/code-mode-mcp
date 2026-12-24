import { expect, test } from "bun:test";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { makeRuntime, tmp } from "./helpers.ts";

const idOf = (text: string) => text.match(/background as "(\w+)"/)?.[1] ?? "";

test("a long script answers with an id, shows progress and then its result", async () => {
  const rt = await makeRuntime();
  const t0 = Date.now();
  const id = idOf((await rt.runOrDetach('console.log("step 1"); await sleep(600); return "the end"', 5000, {}, {}, 0)).text);
  expect(Date.now() - t0).toBeLessThan(300);
  expect((await rt.run("return 1 + 1", 5000)).text).toContain("\n2\n"); // the session is free meanwhile
  const now = await rt.status(id, { waitMs: 50 });
  expect(now.text).toContain("is running for");
  expect(now.text).toContain("step 1");
  expect((await rt.status()).text).toContain(`${id}  running`);
  expect((await rt.status(id, { waitMs: 5000 })).text).toContain("the end");
  const later = await makeRuntime({ home: rt.home }); // another session
  expect((await later.status(id)).text).toContain("the end");
});

test("a fast script answers directly", async () => {
  const rt = await makeRuntime();
  expect((await rt.runOrDetach("return 5", 5000, {}, {}, 1000)).text).toContain("--- result ---\n5");
});

test("cancel stops it, and it can be resumed", async () => {
  const rt = await makeRuntime();
  const f = join(tmp(), "f");
  const id = idOf((await rt.runOrDetach(`await sh("touch ${f}"); await sleep(args.ms); return "finished"`, 9000, { ms: 8000 }, {}, 0)).text);
  while (!existsSync(f)) await Bun.sleep(10);
  await Bun.sleep(100);
  expect((await rt.status(id, { cancel: true })).text).toContain(`resume: "${id}"`);
  const r = await rt.runOrDetach(undefined, 5000, { ms: 0 }, { resume: id }, 5000);
  expect(r.text).toContain("finished");
  expect(r.text).toContain("resumed: 1 finished calls");
});

test("unknown ids are errors", async () => {
  expect((await (await makeRuntime()).status("../../etc")).isError).toBe(true);
});
