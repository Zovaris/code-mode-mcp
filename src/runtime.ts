import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import * as pathMod from "node:path";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { killAll, type RunCtx, runCtx } from "./context.ts";
import { findUp, type Layer } from "./layers.ts";
import { fs, grep, sh, sleep } from "./local.ts";
import { NOTHING } from "./mcp.ts";
import { type Doc, rank } from "./search.ts";

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

export function fmt(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

// ---------- saved scripts: <layer>/scripts/<name>.js ----------
// Plain function bodies (same as run_script code) with a comment header:
//   // @description What it does
//   // @param name type? what it is      ("?" after the type = optional)
export type Param = { name: string; type: string; optional: boolean; description: string };
export type Script = { name: string; description: string; params: Param[]; body: string; scope: string; file: string };
const NAME_RE = /^[a-zA-Z][\w-]*$/;

export function parseScript(file: string, scope: string): Script {
  const text = readFileSync(file, "utf8");
  const params: Param[] = [];
  let description = "";
  for (const line of text.split("\n")) {
    const d = line.match(/^\/\/\s*@description\s+(.*)$/);
    if (d) description = (d[1] ?? "").trim();
    const p = line.match(/^\/\/\s*@param\s+(\w+)\s+(\S+?)(\?)?(?:\s+(.*))?$/);
    if (p) params.push({ name: p[1] ?? "", type: p[2] ?? "any", optional: !!p[3], description: (p[4] ?? "").trim() });
  }
  return { name: pathMod.basename(file, ".js"), description, params, body: text, scope, file };
}

export const scriptSig = (s: Script) =>
  `${s.name}(${s.params.length ? `{${s.params.map((p) => `${p.name}${p.optional ? "?" : ""}: ${p.type}`).join(", ")}}` : ""}) // ${s.description}${s.scope === "project" ? " [project]" : ""}`;

export type SaveInput = {
  name: string;
  description: string;
  params?: Partial<Param>[];
  code: string;
  scope?: "global" | "project";
  overwrite?: boolean;
};

export type RuntimeOpts = {
  layers: Layer[];
  home: string;
  project?: string;
  config: Record<string, any>;
  mcp: any;
  toolDocs?: () => Promise<{ docs: Doc[]; failed: string[] }>;
  maxOutput?: number;
  outDir?: string;
};

export async function createRuntime(o: RuntimeOpts) {
  const maxOutput = o.maxOutput ?? Number(process.env.CODE_MODE_MAX_OUTPUT ?? 8000);
  const outDir = o.outDir ?? join(homedir(), ".cache/code-mode/out");
  const req = createRequire(join(process.cwd(), "noop.js"));

  function loadScripts(): Map<string, Script> {
    const out = new Map<string, Script>();
    for (const { scope, dir } of o.layers) {
      const d = join(dir, "scripts");
      if (!existsSync(d)) continue;
      for (const f of readdirSync(d).filter((f) => f.endsWith(".js")).sort()) {
        try {
          const s = parseScript(join(d, f), scope);
          out.set(s.name, s);
        } catch (e) {
          console.error(`code-mode: script ${f} failed: ${e}`);
        }
      }
    }
    return out;
  }

  function saveScript(s: SaveInput): string {
    if (!NAME_RE.test(s.name)) throw new Error(`invalid name "${s.name}": letters, digits, - and _`);
    new AsyncFunction("args", s.code); // syntax check
    let base = o.home;
    if (s.scope === "project") {
      const git = findUp(".git");
      base = o.project ?? join(git ? pathMod.dirname(git) : process.cwd(), ".code-mode");
    }
    const dir = join(base, "scripts");
    const file = join(dir, `${s.name}.js`);
    if (existsSync(file) && !s.overwrite) throw new Error(`script "${s.name}" exists at ${file}; pass overwrite: true to replace it`);
    const header = [
      `// @description ${s.description.replace(/\n/g, " ")}`,
      ...(s.params ?? []).map(
        (p) => `// @param ${p.name} ${p.type ?? "any"}${p.optional ? "?" : ""}${p.description ? ` ${p.description}` : ""}`,
      ),
    ].join("\n");
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, `${header}\n\n${s.code.trim()}\n`);
    return file;
  }

  // ---------- helpers: <layer>/lib/*.js ----------
  // `export default ({ fs, sh, grep, mcp, path, config }) => ({ fnName: async (...) => ... })`
  // and optionally `export const docs = { fnName: "fnName(args) -> result // what it does" }`.
  const helpers: Record<string, unknown> = {};
  const helperDocMap = new Map<string, string>();
  for (const { dir } of o.layers) {
    const lib = join(dir, "lib");
    if (!existsSync(lib)) continue;
    for (const f of readdirSync(lib).filter((f) => /\.m?js$/.test(f)).sort()) {
      try {
        const mod = await import(pathToFileURL(join(lib, f)).href);
        const made =
          typeof mod.default === "function"
            ? await mod.default({ fs, sh, grep, mcp: o.mcp, path: pathMod, config: o.config })
            : mod.default;
        for (const [k, v] of Object.entries(made ?? {})) {
          helpers[k] = v;
          helperDocMap.set(k, mod.docs?.[k] ?? `${k}(...)`);
        }
      } catch (e) {
        console.error(`code-mode: helper ${join(lib, f)} failed: ${e}`);
      }
    }
  }
  const helperDocs = [...helperDocMap.values()];

  // Everything callable: tools of every MCP server, helpers and saved scripts.
  async function search(query: string, opts: { limit?: number } = {}): Promise<string> {
    const { docs, failed } = (await o.toolDocs?.()) ?? { docs: [], failed: [] };
    const own: Doc[] = [
      ...helperDocs.map((d): Doc => ({ text: d, fields: [[d.split("(")[0] ?? "", 4], [d, 1]] })),
      ...[...loadScripts().values()].map((s): Doc => ({ text: `scripts.run: ${scriptSig(s)}`, fields: [[s.name, 4], [s.description, 1]] })),
    ];
    return [...rank([...own, ...docs], query, opts.limit ?? 8).map((d) => d.text), ...failed].join("\n") || NOTHING;
  }

  // In its own block, so a script may declare a name the API already uses (`const path = ...`).
  const compile = (names: string[], code: string) => new AsyncFunction(...names, `{${code}\n}`);

  function buildApi(log: (...a: unknown[]) => void) {
    const console = { log, info: log, warn: log, error: log, debug: log };
    const api: Record<string, unknown> = {
      ...helpers,
      fs, sh, grep, sleep, console, search,
      mcp: o.mcp,
      // Not in the docs: models trained on other code modes write tools.search and tools.<server>.<tool>.
      tools: new Proxy({}, { get: (_t, k) => (k === "search" ? search : o.mcp[k]) }),
      config: o.config,
      cwd: process.cwd(),
      path: pathMod,
      require: req,
      help: (kw = "") => {
        const k = String(kw).toLowerCase();
        const scripts = [...loadScripts().values()].map((s) => `scripts.run("${s.name}", ${scriptSig(s).replace(/^[^(]+/, "")}`);
        return [...helperDocs, ...scripts].filter((d) => d.toLowerCase().includes(k)).join("\n");
      },
    };
    const scriptsApi = {
      list: () => [...loadScripts().values()].map(scriptSig),
      run: (name: string, args: Record<string, unknown> = {}) => {
        const s = loadScripts().get(name);
        if (!s) throw new Error(`unknown script "${name}". Saved: ${[...loadScripts().keys()].join(", ") || "(none)"}`);
        return compile([...Object.keys(api), "args"], s.body)(...Object.values(api), args);
      },
    };
    api.scripts = new Proxy(scriptsApi, {
      get: (t: any, k: string | symbol) =>
        typeof k !== "string" || k === "then" ? undefined : k in t ? t[k] : (args?: Record<string, unknown>) => scriptsApi.run(k, args),
    });
    return api;
  }

  // Output over the limit goes to a file, so the model can look into it instead of running the script again.
  // Private to the user (it may hold anything a script read) and removed after a day.
  function spill(full: string): string | undefined {
    try {
      mkdirSync(outDir, { recursive: true, mode: 0o700 });
      for (const f of readdirSync(outDir)) {
        const p = join(outDir, f);
        if (Date.now() - (statSync(p, { throwIfNoEntry: false })?.mtimeMs ?? 0) > 86_400_000) rmSync(p, { force: true });
      }
      const file = join(outDir, `${randomUUID().slice(0, 8)}.txt`);
      writeFileSync(file, full, { mode: 0o600 });
      return file;
    } catch (e) {
      console.error(`code-mode: could not save long output: ${e}`);
      return undefined;
    }
  }

  // Runs a script body. On timeout or when the script returns, the run's signal aborts: pending
  // API calls reject, later ones throw, and every process it spawned is killed. Nothing keeps
  // running in the background after the result is returned.
  async function run(code: string, timeoutMs: number, args: Record<string, unknown> = {}) {
    const logs: string[] = [];
    const ac = new AbortController();
    const ctx: RunCtx = { signal: ac.signal, procs: new Set() };
    const t0 = performance.now();
    let result: unknown;
    let error: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    await runCtx.run(ctx, async () => {
      const api = buildApi((...a: unknown[]) => {
        if (!ac.signal.aborted) logs.push(a.map(fmt).join(" "));
      });
      try {
        const fn = compile([...Object.keys(api), "args"], code);
        const pending = fn(...Object.values(api), args);
        pending.catch(() => {}); // after a timeout its rejection is expected and must not crash the server
        result = await Promise.race([
          pending,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              const e = new Error(`timeout after ${timeoutMs}ms; script cancelled and its processes killed`);
              ac.abort(e);
              reject(e);
            }, timeoutMs);
          }),
        ]);
      } catch (e: any) {
        // The whole message (it may carry hints) plus where in the script it happened; frames of this server are noise.
        const frames = String(e?.stack ?? "").split("\n").filter((l) => /^\s+at .*<anonymous>:\d+/.test(l)).slice(0, 2);
        error = [String(e), ...frames].join("\n");
      } finally {
        clearTimeout(timer);
        if (!ac.signal.aborted) ac.abort(new Error("script already returned; background work cancelled"));
        killAll(ctx);
      }
    });

    const ms = Math.round(performance.now() - t0);
    const render = (show: (v: unknown) => string) =>
      (logs.length ? `--- logs ---\n${logs.join("\n")}\n` : "") +
      (error ? `--- error ---\n${error}\n` : `--- result ---\n${result === undefined ? "(undefined)" : show(result)}\n`);
    let out = render(fmt);
    if (out.length > maxOutput) {
      // Indented in the file: one-line JSON is useless to grep or read by lines.
      const file = spill(render((v) => (typeof v === "object" ? (JSON.stringify(v, null, 1) ?? fmt(v)) : fmt(v))));
      // Keep the end too: errors and the last lines of a log are there.
      const tail = Math.floor(maxOutput / 4);
      const where = file ? `full output in ${file}; grep or read it there, don't rerun` : "return less";
      out = `${out.slice(0, maxOutput - tail)}\n…[${out.length - maxOutput} of ${out.length} chars cut; ${where}]…\n${out.slice(-tail)}`;
    }
    return { text: `${out}(${ms}ms)`, isError: !!error };
  }

  return { run, loadScripts, saveScript, helperDocs, maxOutput };
}
