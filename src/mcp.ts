import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { callable, settle } from "./call.ts";
import { checkCancelled, currentSignal } from "./context.ts";
import type { Effect } from "./journal.ts";
import type { ServerCfg } from "./layers.ts";
import { type Doc, found, words } from "./search.ts";
import { mergeShape, type Shape, shapeOf, showShape } from "./shape.ts";

// Secrets stay out of the config: "${cmd:security find-generic-password ...}" runs a command,
// "${env:VAR}" reads the environment.
export function expand(v: string): string {
  return v
    .replace(/\$\{env:([^}]+)\}/g, (_m, k) => {
      const value = process.env[k];
      if (value === undefined) throw new Error(`environment variable ${k} is not set (it is used in servers.json)`);
      return value;
    })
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
  if (res?.structuredContent !== undefined && !res.isError) return res.structuredContent;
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

type CachedTool = { name: string; description: string; inputSchema: any; outputSchema?: any; annotations?: any };
const LIST_TTL = 86_400_000; // servers add and rename tools
const MAX_DOCS = 4000; // unfiltered docs longer than this become a list of names
const MAX_RETURNS = 600;
const MAX_FOUND = 4000;
const MAX_SHORT = 300;
export const NOTHING = "nothing found; try other words, or mcp.servers() and mcp.docs(server)";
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
    if (cached && Date.now() - statSync(file).mtimeMs < LIST_TTL) return cached;
    checkCancelled();
    try {
      const tools = (await listAll(server)).map((t) => ({
        name: t.name, description: t.description ?? "", inputSchema: t.inputSchema, outputSchema: t.outputSchema, annotations: t.annotations,
      }));
      writeCache(file, tools);
      return tools;
    } catch (e) {
      if (cached) return cached; // an old list is better than none
      throw e;
    }
  }

  // Servers with many tools send them in pages.
  async function listAll(server: string) {
    const c = await client(server);
    const tools = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await c.listTools(cursor ? { cursor } : undefined);
      tools.push(...page.tools);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) break; // a server that repeats its cursor would loop forever
      if (cursor) seen.add(cursor);
    } while (cursor);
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

  // A wrong tool name or wrong arguments: say what is right, so fixing it needs no extra docs call.
  async function hint(server: string, tool: string, message: string): Promise<string> {
    let tools = await toolList(server);
    if (!tools.some((t) => t.name === tool)) tools = await toolList(server, true);
    const known = tools.find((t) => t.name === tool);
    const shapes = readShapes(server);
    if (known) {
      return /-32602|invalid (arg|param|input)|validation|required|missing/i.test(message) ? `\nSignature: ${signature(known, shapes)}` : "";
    }
    // The server knows the tool even if it does not list it (old names): suggesting others would mislead.
    if (!message.includes(tool) || !/not found|unknown|no such|does ?n.t exist|does not exist/i.test(message)) return "";
    const want = words(tool);
    const score = (name: string) => {
      const have = words(name);
      return want.filter((w) => have.includes(w)).length / Math.max(want.length, have.length);
    };
    const close = tools
      .map((t) => ({ t, n: score(t.name) }))
      .filter((x) => x.n)
      .sort((a, b) => b.n - a.n)
      .slice(0, 5);
    // Not "does not exist": some servers still accept old names they no longer list.
    const intro = `\n"${tool}" is not in ${server}'s tool list.`;
    return close.length
      ? `${intro} Closest:\n${close.map((x) => clip(signature(x.t, shapes), 500)).join("\n")}`
      : `${intro} Tools: ${clip(tools.map((t) => t.name).join(", "), 1500)}`;
  }

  const matches = (t: { name: string; description?: string }, f?: string) => {
    if (!f || `${t.name} ${t.description ?? ""}`.toLowerCase().includes(f.toLowerCase())) return true;
    const have = words(t.name);
    const want = words(f);
    return want.length > 0 && want.every((w) => have.includes(w));
  };

  // Servers say which tools only read; without that, a call is taken as one that must not be repeated blindly.
  const effectOf = (server: string, tool: string): Effect => {
    const a = readCache(cacheFile(server))?.find?.((t: CachedTool) => t.name === tool)?.annotations;
    return a?.readOnlyHint ? "read" : a?.idempotentHint ? "retry" : "once";
  };
  const callTool = callable("mcp", async (server: string, tool: string, args: Record<string, unknown>) => {
    const c = await client(server);
    let out: any;
    try {
      out = unwrap(await c.callTool({ name: tool, arguments: args }, undefined, { signal: currentSignal() }));
    } catch (e: any) {
      if (currentSignal()?.aborted) throw e;
      const message = String(e?.message ?? e);
      throw new Error(`${server}.${tool}: ${message}${await hint(server, tool, message).catch(() => "")}`);
    }
    learn(server, tool, out);
    return out;
  }, (server, tool) => effectOf(server, tool));

  async function toolDocs(): Promise<{ docs: Doc[]; failed: string[] }> {
    const failed: string[] = [];
    const lists = await Promise.all(
      Object.keys(serverCfgs).map(async (server) => {
        try {
          const shapes = readShapes(server);
          const at = /^[A-Za-z_$][\w$]*$/.test(server) ? `mcp.${server}.` : `mcp[${JSON.stringify(server)}].`;
          return (await toolList(server)).map((t): Doc => {
            const full = signature(t, shapes);
            const line = (max: number) =>
              `${at}${full.length > max ? `${full.slice(0, max)}… (all: mcp.docs("${server}", "${t.name}"))` : full} // ${firstLine(t.description)}`;
            return {
              text: line(MAX_FOUND),
              short: line(MAX_SHORT),
              fields: [[t.name, 4], [server, 2], [Object.keys(t.inputSchema?.properties ?? {}).join(" "), 1], [t.description, 1]],
            };
          });
        } catch (e: any) {
          if (currentSignal()?.aborted) throw e;
          failed.push(`(${server} could not be searched: ${clip(String(e?.message ?? e), 200)})`);
          return [];
        }
      }),
    );
    return { docs: lists.flat(), failed };
  }

  // One line per server for the tool description. Never connects: it comes from servers.json, or from the
  // things its cached tools are about (ListIssues, CreateIssue, GetTeam -> issue, team).
  const about = (server: string): string => {
    const text = serverCfgs[server]?.description;
    if (typeof text === "string") return clip(text.replace(/\s+/g, " ").trim(), 100);
    const tools = readCache(cacheFile(server));
    if (!Array.isArray(tools)) return "";
    const count = new Map<string, number>();
    for (const t of tools) for (const w of new Set(words(String(t.name)).slice(1))) count.set(w, (count.get(w) ?? 0) + 1);
    return [...count].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([w]) => w).join(", ");
  };

  const api: Record<string, any> = {
    servers: () => Object.keys(serverCfgs),
    // Input schemas are big, so they come only with a filter.
    async tools(server: string, filter?: string) {
      checkCancelled();
      const tools = await listAll(server);
      if (!filter) return tools.map((t) => ({ name: t.name, description: firstLine(t.description ?? "") }));
      return tools
        .filter((t) => matches(t, filter))
        .map((t) => ({ name: t.name, description: (t.description ?? "").slice(0, 300), input: t.inputSchema }));
    },
    async call(server: string, tool: string, args: Record<string, unknown> = {}) {
      return callTool(server, tool, args);
    },
    // Ranked tools of every server, as ready-to-call signatures.
    async search(query: string, o: { limit?: number } = {}) {
      const { docs, failed } = await toolDocs();
      return [...found(docs, await settle(query), o.limit), ...failed].join("\n") || NOTHING;
    },
    // Compact TS-like signatures, cached on disk so reading them needs no connection.
    async docs(server: string, filter?: string, o: { refresh?: boolean } = {}) {
      if (typeof server !== "string" || !Object.hasOwn(serverCfgs, server)) await client(server); // throws the helpful error
      const tools = await toolList(server, o.refresh);
      const shapes = readShapes(server);
      const text = tools
        .filter((t) => matches(t, filter))
        .map((t) => `${signature(t, shapes)} // ${firstLine(t.description)}`)
        .join("\n");
      if (text && (filter || text.length <= MAX_DOCS)) return text;
      const why = filter ? `nothing matches "${filter}"; these are the names` : "names only";
      return `${tools.map((t) => t.name).join(", ")}\n(${why}; mcp.docs("${server}", "keyword") gives signatures)`;
    },
  };

  // mcp.<server>.<tool>(args) and mcp["server-name"].<tool>(args)
  const mcp = new Proxy(api, {
    get(target, server: string | symbol) {
      if (typeof server !== "string" || server === "then") return undefined;
      if (server in target) return target[server];
      return new Proxy({}, {
        get: (_t, tool: string | symbol) =>
          typeof tool === "string" && tool !== "then" && tool !== "toJSON" ? (args?: Record<string, unknown>) => api.call(server, tool, args) : undefined,
      });
    },
  });

  async function closeAll() {
    await Promise.all([...clients.values()].map(async (c) => (await c).close().catch(() => {})));
    clients.clear();
  }

  return { mcp, closeAll, about, toolDocs };
}
