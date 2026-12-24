import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { createMcp, expand } from "../src/mcp.ts";
import { tmp } from "./helpers.ts";

const cfg = { paged: { command: process.execPath, args: [join(import.meta.dir, "fixtures/paged-server.ts")] } };
const { mcp, closeAll } = createMcp(cfg, { version: "test", cacheDir: tmp() });
afterAll(closeAll);

test("tools of every page are listed", async () => {
  expect(await mcp.docs("paged")).toContain("rollback_release");
  expect((await mcp.tools("paged")).length).toBe(3);
});

test("an error with structured content is still an error", async () => {
  await expect(mcp.paged.list_hosts()).rejects.toThrow("deploy is locked");
});

test("a missing environment variable is named", () => {
  expect(() => expand("Bearer ${env:CODE_MODE_TEST_MISSING}")).toThrow("CODE_MODE_TEST_MISSING is not set");
});
