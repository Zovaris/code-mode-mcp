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

describe("listing", () => {
  test("long docs without a filter are names only", async () => {
    await mcp.docs("echo");
    const file = readdirSync(cacheDir).find((f) => /^echo-\w+\.json$/.test(f)) ?? "";
    const many = Array.from({ length: 80 }, (_, i) => ({ name: `tool_${i}`, description: "x".repeat(80), inputSchema: {} }));
    writeFileSync(join(cacheDir, file), JSON.stringify(many));
    const all = await mcp.docs("echo");
    expect(all).toStartWith("tool_0, tool_1,");
    expect(all).toContain("names only");
    expect(all.length).toBeLessThan(1500);
    expect(await mcp.docs("echo", "tool_7")).toContain("tool_7() // ");
    expect(await mcp.docs("echo", "nothing-like-it")).toContain('nothing matches "nothing-like-it"');
  });
  test("a keyword finds a tool whatever its naming style", async () => {
    const file = readdirSync(cacheDir).find((f) => /^echo-\w+\.json$/.test(f)) ?? "";
    writeFileSync(join(cacheDir, file), JSON.stringify(["ListIssues", "ListIssueLabels", "GetTeam"].map((name) => ({ name, description: "", inputSchema: {} }))));
    expect(await mcp.docs("echo", "list_issues")).toBe("ListIssues() // \nListIssueLabels() // ");
    expect(await mcp.docs("echo", "getTeams")).toBe("GetTeam() // ");
  });
  test("tools includes input schemas only with a filter", async () => {
    expect((await mcp.tools("echo"))[0]).toEqual({ name: "echo", description: "Echo text back." });
    expect((await mcp.tools("echo", "echo"))[0].input.properties.text).toBeDefined();
  });
});
