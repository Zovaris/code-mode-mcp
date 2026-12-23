import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { checkCancelled, currentSignal } from "./context.ts";
import type { ServerCfg } from "./layers.ts";
import { mergeShape, type Shape, shapeOf, showShape } from "./shape.ts";

// Secrets stay out of the config: "${cmd:security find-generic-password ...}" runs a command,
// "${env:VAR}" reads the environment.
export function expand(v: string): string {
  return v
    .replace(/\$\{env:([^}]+)\}/g, (_m, k) => process.env[k] ?? "")
    .replace(/\$\{cmd:([^}]+)\}/g, (_m, cmd) => {
      try {
        return execFileSync("/bin/bash", ["-lc", cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      } catch (e: any) {
        throw new Error(`config command failed: ${cmd}: ${String(e?.stderr ?? e).trim()}`);
      }
    });
}
const expandAll = (o?: Record<string, string>) => o && Object.fromEntries(Object.entries(o).map(([k, v]) => [k, expand(v)]));

export function unwrap(res: any): any {
  if (res?.structuredContent !== undefined) return res.structuredContent;
  const vals = (res?.content ?? []).map((p: any) => {
    if (p.type !== "text") return p;
    try {
      return JSON.parse(p.text);
    } catch {
      return p.text;
    }
  });
  const out = vals.length === 1 ? vals[0] : vals;
  if (res?.isError) throw new Error(typeof out === "string" ? out : JSON.stringify(out));
  return out;
}

type CachedTool = { name: string; description: string; inputSchema: any; outputSchema?: any };
const MAX_RETURNS = 600;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const firstLine = (s: string) => (s.split(/\n|(?<=\.)\s/)[0] ?? "").slice(0, 100);

function tsType(s: any): string {
  if (!s) return "any";
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (s.enum) return s.enum.slice(0, 6).map((v: unknown) => JSON.stringify(v)).join("|") + (s.enum.length > 6 ? "|…" : "");
  if (s.anyOf || s.oneOf) return (s.anyOf ?? s.oneOf).map(tsType).filter((t: string) => t !== "null").join("|");
  const t = Array.isArray(s.type) ? s.type.filter((x: string) => x !== "null")[0] : s.type;
  if (t === "array") return `${tsType(s.items)}[]`;
  if (t === "integer") return "number";
  if (t === "object") return s.properties ? `{${sig(s)}}` : "object";
  return t ?? "any";
}

export function sig(schema: any): string {
  const props = schema?.properties ?? {};
  const req = new Set<string>(schema?.required ?? []);
  return Object.entries(props)
    .map(([k, v]) => `${k}${req.has(k) ? "" : "?"}: ${tsType(v)}`)
    .join(", ");
}

export function createMcp(serverCfgs: Record<string, ServerCfg>, opts: { version: string; cacheDir?: string }) {
  const cacheDir = opts.cacheDir ?? join(homedir(), ".cache/code-mode");
  const clients = new Map<string, Promise<Client>>();

  function client(name: string): Promise<Client> {
    if (typeof name !== "string") throw new Error(`MCP server name must be a string, got ${String(name)}. Call mcp.servers() to list them.`);
    const cfg = Object.hasOwn(serverCfgs, name) ? serverCfgs[name] : undefined;
    if (!cfg) {
      const known = Object.keys(serverCfgs);
      throw new Error(
        known.length
          ? `unknown MCP server "${name}". Configured: ${known.join(", ")}.`
          : `unknown MCP server "${name}". No servers are configured; add mcpServers to servers.json in your code-mode layer folder.`,
      );
    }
    let c = clients.get(name);
    if (!c) {
      c = (async () => {
        const cl = new Client({ name: "code-mode", version: opts.version });
        const transport = cfg.url
          ? new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: expandAll(cfg.headers) } })
          : new StdioClientTransport({
              command: cfg.command ?? "",
              args: cfg.args ?? [],
              env: { ...(process.env as Record<string, string>), ...(expandAll(cfg.env) ?? {}) },
              cwd: cfg.cwd,
              stderr: "ignore",
            });
        await cl.connect(transport);
        return cl;
      })();
      c.catch(() => clients.delete(name));
      clients.set(name, c);
    }
    return c;
  }

  // Keyed by the server's config too, so a project layer that redefines a server name never reads another server's cache.
  const cacheFile = (server: string, kind = "") => {
    const cfgHash = createHash("sha256").update(JSON.stringify(serverCfgs[server] ?? null)).digest("hex").slice(0, 12);
    return join(cacheDir, `${server}-${cfgHash}${kind}.json`);
  };
  const readCache = (file: string): any => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return undefined; // missing or damaged: rebuilt by the caller
    }
  };
  // Several clients may share the cache, so replace the file whole.
  const writeCache = (file: string, data: unknown) => {
    mkdirSync(cacheDir, { recursive: true });
    const part = `${file}.${process.pid}.tmp`;
    writeFileSync(part, JSON.stringify(data));
    renameSync(part, file);
  };

  async function toolList(server: string, refresh = false): Promise<CachedTool[]> {
    const file = cacheFile(server);
    const cached = refresh ? undefined : readCache(file);
    if (cached) return cached;
    checkCancelled();
    const res = await (await client(server)).listTools();
    const tools = res.tools.map((t) => ({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema, outputSchema: t.outputSchema }));
    writeCache(file, tools);
    return tools;
  }

  const readShapes = (server: string): Record<string, Shape> => readCache(cacheFile(server, ".shapes")) ?? {};

  function learn(server: string, tool: string, value: unknown) {
    try {
      const shapes = readShapes(server);
      const old = Object.hasOwn(shapes, tool) ? shapes[tool] : undefined;
      const next = old === undefined ? shapeOf(value) : mergeShape(old, shapeOf(value));
      if (JSON.stringify(next) !== JSON.stringify(old)) writeCache(cacheFile(server, ".shapes"), { ...shapes, [tool]: next });
    } catch (e) {
      console.error(`code-mode: could not cache the shape of ${server}.${tool}: ${e}`);
    }
  }

  function signature(t: CachedTool, shapes: Record<string, Shape>): string {
    const seen = Object.hasOwn(shapes, t.name) ? shapes[t.name] : undefined;
    const returns = seen !== undefined && seen !== "null" ? showShape(seen) : t.outputSchema ? tsType(t.outputSchema) : "";
    return `${t.name}(${sig(t.inputSchema)})${returns ? ` -> ${clip(returns, MAX_RETURNS)}` : ""}`;
  }

  const matches = (t: { name: string; description?: string }, f?: string) =>
    !f || `${t.name} ${t.description ?? ""}`.toLowerCase().includes(f.toLowerCase());

  const api: Record<string, any> = {
    servers: () => Object.keys(serverCfgs),
    async tools(server: string, filter?: string) {
      checkCancelled();
      const { tools } = await (await client(server)).listTools();
      return tools
        .filter((t) => matches(t, filter))
        .map((t) => ({ name: t.name, description: (t.description ?? "").slice(0, 300), input: t.inputSchema }));
    },
    async call(server: string, tool: string, args: Record<string, unknown> = {}) {
      checkCancelled();
      const out = unwrap(await (await client(server)).callTool({ name: tool, arguments: args }, undefined, { signal: currentSignal() }));
      learn(server, tool, out);
      return out;
    },
    // Compact TS-like signatures, cached on disk so reading them needs no connection.
    async docs(server: string, filter?: string, o: { refresh?: boolean } = {}) {
      if (typeof server !== "string" || !Object.hasOwn(serverCfgs, server)) await client(server); // throws the helpful error
      const tools = await toolList(server, o.refresh);
      const shapes = readShapes(server);
      return tools
        .filter((t) => matches(t, filter))
        .map((t) => `${signature(t, shapes)} // ${firstLine(t.description)}`)
        .join("\n");
    },
  };

  // mcp.<server>.<tool>(args) and mcp["server-name"].<tool>(args)
  const mcp = new Proxy(api, {
    get(target, server: string | symbol) {
      if (typeof server !== "string" || server === "then") return undefined;
      if (server in target) return target[server];
      return new Proxy({}, {
        get: (_t, tool: string | symbol) =>
          typeof tool === "string" && tool !== "then" ? (args?: Record<string, unknown>) => api.call(server, tool, args) : undefined,
      });
    },
  });

  async function closeAll() {
    await Promise.all([...clients.values()].map(async (c) => (await c).close().catch(() => {})));
    clients.clear();
  }

  return { mcp, closeAll };
}
