import { afterAll, describe, expect, test } from "bun:test";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMcp, sig } from "../src/mcp.ts";
import { tmp } from "./helpers.ts";

const cfg = { echo: { command: process.execPath, args: [join(import.meta.dir, "fixtures/echo-server.ts")] } };
const cacheDir = tmp();
const { mcp, closeAll } = createMcp(cfg, { version: "test", cacheDir });
afterAll(closeAll);

describe("learned results", () => {
  test("docs shows the returned fields after the first call, also in a new process", async () => {
    expect(await mcp.docs("echo", "echo")).not.toContain("->");
    await mcp.echo.echo({ text: "a" });
    expect(await mcp.docs("echo", "echo")).toBe("echo(text: string, times?: number) -> {echoed} // Echo text back.");
    const other = createMcp(cfg, { version: "test", cacheDir });
    expect(await other.mcp.docs("echo", "echo")).toContain("-> {echoed}");
    await other.closeAll();
  });
  test("a damaged cache is rebuilt and never breaks a call", async () => {
    for (const f of readdirSync(cacheDir)) writeFileSync(join(cacheDir, f), "{broken");
    expect(await mcp.echo.echo({ text: "a" })).toEqual({ echoed: "a" });
    expect(await mcp.docs("echo", "echo")).toContain("-> {echoed}");
  });
});

describe("error hints", () => {
  test("wrong arguments give the signature", async () => {
    await expect(mcp.echo.echo({ txt: "a" })).rejects.toThrow("Signature: echo(text: string, times?: number)");
  });
  test("an unknown tool gives the closest ones", async () => {
    await expect(mcp.echo.echo_text({})).rejects.toThrow(/"echo_text" is not in echo's tool list\. Closest:\necho\(text: string/);
    await expect(mcp.echo.zzz({})).rejects.toThrow('"zzz" is not in echo\'s tool list. Tools: echo, fail');
  });
  test("a tool the server accepts but does not list gets no suggestions", async () => {
    await expect(mcp.echo.fail()).rejects.toThrow("boom"); // fills the cache
    await expect(mcp.echo.hidden({})).rejects.toThrow(/^echo\.hidden: Input validation error: bad id$/);
  });
  test("other tool errors stay as they are", async () => {
    await expect(mcp.echo.fail()).rejects.toThrow(/^echo\.fail: boom$/);
  });
});

test("signatures show constants, so union options can be told apart", () => {
  const option = (type: string) => ({ type: "object", properties: { type: { type: "string", const: type } }, required: ["type"] });
  expect(sig({ properties: { view: { anyOf: [option("all"), option("mine")] } } })).toBe('view?: {type: "all"}|{type: "mine"}');
});
