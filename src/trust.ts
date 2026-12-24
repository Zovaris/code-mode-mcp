import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readJson } from "./layers.ts";

// A project's .code-mode/ holds code that runs when the server starts and commands for MCP servers. Opening a
// cloned repository must not run it, so it is ignored until the user approves that folder, once.
const listFile = (home: string) => join(home, "trusted.json");
const real = (dir: string) => {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
};
const read = (home: string): string[] => {
  const list = readJson(listFile(home));
  return Array.isArray(list) ? list.filter((x) => typeof x === "string") : [];
};

export const isTrusted = (home: string, dir: string) => read(home).includes(real(dir));

export function setTrust(home: string, dir: string, on: boolean) {
  const path = real(dir);
  const next = [...read(home).filter((d) => d !== path), ...(on ? [path] : [])];
  mkdirSync(home, { recursive: true });
  const part = `${listFile(home)}.${process.pid}.tmp`;
  writeFileSync(part, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(part, listFile(home));
}

// What approving it allows, for the user to read.
export function contents(dir: string): string[] {
  const files = (sub: string) => (existsSync(join(dir, sub)) ? readdirSync(join(dir, sub)).filter((f) => /\.m?js$/.test(f)).map((f) => join(sub, f)) : []);
  const raw = readJson(join(dir, "servers.json"));
  const servers = Object.entries<any>(raw?.mcpServers ?? raw ?? {}).map(([name, s]) => `${name}: ${s?.url ?? [s?.command, ...(s?.args ?? [])].join(" ")}`);
  return [
    ...files("lib").map((f) => `runs at startup   ${f}`),
    ...servers.map((s) => `MCP server        ${s}`),
    ...files("scripts").map((f) => `saved script      ${f}`),
    ...["config.json", "vars.json"].filter((f) => existsSync(join(dir, f))).map((f) => `values            ${f}`),
  ];
}
