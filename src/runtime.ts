import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import * as pathMod from "node:path";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Script as Parser } from "node:vm";
import { known, settle } from "./call.ts";
import { killAll, newCtx, type RunCtx, runCtx } from "./context.ts";
import { Journal } from "./journal.ts";
import { findUp, type Layer } from "./layers.ts";
import { fetch, fs, grep, sh, sleep } from "./local.ts";
import { NOTHING } from "./mcp.ts";
import { type ImageBlock, image, lifter } from "./media.ts";
import { type Doc, rank } from "./search.ts";
import { setTrust } from "./trust.ts";
import { createVars } from "./vars.ts";
import { createWeb, redact } from "./web.ts";

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

// JSON drops or empties what it does not know (Set, Map, Error, Response, bigint): say what they held.
function plain(v: any, above: unknown[] = [], lift?: (v: any) => string | undefined): any {
  if (typeof v === "bigint") return String(v);
  if (v === null || typeof v !== "object") return v;
  if (above.includes(v)) return "[circular]";
  const lifted = lift?.(v);
  if (lifted) return lifted;
  const deeper = (x: unknown) => plain(x, [...above, v], lift);
  if (Array.isArray(v)) return v.map(deeper);
  if (typeof v.toJSON === "function" && !ArrayBuffer.isView(v)) return deeper(v.toJSON());
  if (v instanceof Error) return deeper(Object.assign({ name: v.name, message: v.message }, v, v.cause === undefined ? {} : { cause: v.cause }));
  if (v instanceof Set) return [...v].map(deeper);
  if (v instanceof Map) return [...v.keys()].every((k) => typeof k === "string") ? deeper(Object.fromEntries(v)) : [...v].map(deeper);
  if (v instanceof Headers) return Object.fromEntries(v);
  if (v instanceof Response) return { status: v.status, url: v.url, body: "[not read: use await response.json() or .text()]" };
  if (v instanceof RegExp) return String(v);
  if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return `[${v.byteLength} bytes of binary data]`;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deeper(x)]));
}

export function fmt(v: unknown, indent?: number): string {
  if (typeof v === "string") return v;
  if (v instanceof Error) return String(v);
  try {
    return JSON.stringify(plain(v), null, indent) ?? String(v);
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
  untrusted?: string; // a project folder that exists and is not loaded
  config: Record<string, any>;
  mcp: any;
  toolDocs?: () => Promise<{ docs: Doc[]; failed: string[] }>;
  maxOutput?: number;
  outDir?: string;
};

export type RunOpts = { resume?: string; rerun?: boolean };
export type RunResult = { text: string; isError: boolean; images?: ImageBlock[] };
type Job = { id: string; at: number; ctx: RunCtx; ac: AbortController; logs: string[]; end: Promise<RunResult>; result?: RunResult };

export async function createRuntime(o: RuntimeOpts) {
  const maxOutput = o.maxOutput ?? Number(process.env.CODE_MODE_MAX_OUTPUT ?? 8000);
  const outDir = o.outDir ?? join(homedir(), ".cache/code-mode/out");
  const runsDir = join(pathMod.dirname(outDir), "runs");
  const jobs = new Map<string, Job>();
  const active = new Map<RunCtx, AbortController>();
  const state: Record<string, unknown> = {}; // kept between runs, in memory: gone when the server stops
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

  function layerDir(scope?: "global" | "project"): string {
    if (scope !== "project") return o.home;
    if (o.untrusted) throw new Error(`${o.untrusted} is not trusted by the user, so nothing is saved there; use the global scope`);
    if (o.project) return o.project;
    const git = findUp(".git");
    const dir = join(git ? pathMod.dirname(git) : process.cwd(), ".code-mode");
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
      setTrust(o.home, dir, true); // made here, not brought by a repository
    }
    return dir;
  }
  const vars = createVars(o.layers, layerDir);
  const web = createWeb(vars.all);

  function saveScript(s: SaveInput): string {
    if (!NAME_RE.test(s.name)) throw new Error(`invalid name "${s.name}": letters, digits, - and _`);
    new AsyncFunction("args", s.code); // syntax check
    const dir = join(layerDir(s.scope), "scripts");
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
            ? await mod.default({ fs, sh, grep, fetch, web, mcp: o.mcp, vars, path: pathMod, config: o.config })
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
    known("search", opts, ["limit"]);
    const { docs, failed } = (await o.toolDocs?.()) ?? { docs: [], failed: [] };
    const own: Doc[] = [
      ...helperDocs.map((d): Doc => ({ text: d, fields: [[d.split("(")[0] ?? "", 4], [d, 1]] })),
      ...[...loadScripts().values()].map((s): Doc => ({ text: `scripts.run: ${scriptSig(s)}`, fields: [[s.name, 4], [s.description, 1]] })),
    ];
    return [...rank([...own, ...docs], await settle(query), opts.limit ?? 8).map((d) => d.text), ...failed].join("\n") || NOTHING;
  }

  // In its own block, so a script may declare a name the API already uses (`const path = ...`).
  const compile = (names: string[], code: string, name = "script") => {
    try {
      return new AsyncFunction(...names, `{${code}\n}\n//# sourceURL=${name}.js`);
    } catch (e) {
      // That error does not say where. Parsing it as a file does (nothing is run here).
      try {
        new Parser(`(async () => {${code}\n})`, { filename: `${name}.js` });
      } catch (at: any) {
        const where = String(at?.stack ?? "").split("\n").slice(0, 3);
        if (/\.js:\d+$/.test(where[0] ?? "")) throw new SyntaxError([at.message, ...where].join("\n"));
      }
      throw e;
    }
  };

  function buildApi(log: (...a: unknown[]) => void) {
    const console = { log, info: log, warn: log, error: log, debug: log };
    const api: Record<string, unknown> = {
      ...helpers,
      fs, sh, grep, sleep, fetch, web, image, console, vars, state, search,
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
        return compile([...Object.keys(api), "args"], s.body, s.name)(...Object.values(api), args);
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
  function spill(full: string | Uint8Array, name = randomUUID().slice(0, 8), ext = "txt"): string | undefined {
    try {
      mkdirSync(outDir, { recursive: true, mode: 0o700 });
      for (const f of readdirSync(outDir)) {
        const p = join(outDir, f);
        if (Date.now() - (statSync(p, { throwIfNoEntry: false })?.mtimeMs ?? 0) > 86_400_000) rmSync(p, { force: true });
      }
      const file = join(outDir, `${name}.${ext}`);
      writeFileSync(file, full, { mode: 0o600 });
      return file;
    } catch (e) {
      console.error(`code-mode: could not save long output: ${e}`);
      return undefined;
    }
  }

  // A run that did not finish leaves its journal, and its id resumes it.
  function start(givenCode: string | undefined, timeoutMs: number, givenArgs?: Record<string, unknown>, ro: RunOpts = {}): Job {
    const journal = ro.resume
      ? Journal.resume(runsDir, ro.resume, { code: givenCode, args: givenArgs, rerun: ro.rerun })
      : Journal.create(runsDir, givenCode ?? "", givenArgs ?? {});
    const ac = new AbortController();
    const ctx = newCtx(ac.signal, journal);
    const logs: string[] = [];
    active.set(ctx, ac);
    const job: Job = { id: journal.id, at: Date.now(), ctx, ac, logs, end: execute(journal, ctx, ac, logs, timeoutMs) };
    job.end = job.end.then((r) => (job.result = r));
    return job;
  }

  async function run(code: string | undefined, timeoutMs: number, args?: Record<string, unknown>, ro: RunOpts = {}): Promise<RunResult> {
    try {
      return await start(code, timeoutMs, args, ro).end;
    } catch (e: any) {
      return { text: `--- error ---\n${e?.message ?? e}`, isError: true };
    }
  }

  // Answers within waitMs. A script that needs longer goes on in the background and the answer is its id.
  async function runOrDetach(code: string | undefined, timeoutMs: number, args: Record<string, unknown> | undefined, ro: RunOpts, waitMs: number): Promise<RunResult> {
    let job: Job;
    try {
      job = start(code, timeoutMs, args, ro);
    } catch (e: any) {
      return { text: `--- error ---\n${e?.message ?? e}`, isError: true };
    }
    const r = await within(job, waitMs);
    if (r) return r;
    jobs.set(job.id, job);
    // Kept on disk too, so a result nobody asked for yet survives the end of the session.
    job.end.then((done) => spill(done.text, job.id));
    return { text: `Running in the background as "${job.id}" (up to ${Math.round(timeoutMs / 1000)}s). Go on with other work; script_status({id: "${job.id}"}) gives its progress or result.`, isError: false };
  }

  async function within(job: Job, ms: number): Promise<RunResult | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((done) => (timer = setTimeout(() => done(undefined), ms)));
    try {
      return await Promise.race([job.end, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function status(id?: string, opts: { waitMs?: number; cancel?: boolean } = {}): Promise<RunResult> {
    if (!id) {
      const here = [...jobs.values()].map((j) => `${j.id}  ${j.result ? (j.result.isError ? "failed" : "done") : `running for ${Math.round((Date.now() - j.at) / 1000)}s`}`);
      const old = Journal.list(runsDir).filter((r) => !r.active && !jobs.has(r.id)).map((r) => `${r.id}  unfinished, can be resumed  ${r.cwd}`);
      return { text: [...here, ...old].join("\n") || "(no background or unfinished scripts)", isError: false };
    }
    const job = jobs.get(id);
    if (!job) {
      const file = join(outDir, `${id}.txt`);
      if (/^[a-f0-9]{8}$/.test(id) && existsSync(file)) return { text: readFileSync(file, "utf8"), isError: false };
      const left = Journal.list(runsDir).find((r) => r.id === id);
      if (left?.active) return { text: `"${id}" is running in another session`, isError: false };
      return left
        ? { text: `"${id}" stopped before finishing. run_script({resume: "${id}"}) continues it; ${left.done} finished calls will not be repeated.`, isError: false }
        : { text: `unknown script id "${id}"`, isError: true };
    }
    if (opts.cancel && !job.result) {
      job.ac.abort(new Error("cancelled by script_status"));
      return job.end;
    }
    const r = job.result ?? (await within(job, opts.waitMs ?? 0));
    if (r) return r;
    const tail = job.logs.slice(-5).map((l) => (l.length > 300 ? `${l.slice(0, 300)}…` : l));
    return {
      text: redact([`"${id}" is running for ${Math.round((Date.now() - job.at) / 1000)}s; ${job.ctx.journal?.finished ?? 0} calls finished.`, ...(tail.length ? ["--- last logs ---", ...tail] : [])].join("\n")),
      isError: false,
    };
  }

  // Runs a script body. On timeout or when the script returns, the run's signal aborts: pending
  // API calls reject, later ones throw, and every process it spawned is killed.
  async function execute(journal: Journal, ctx: RunCtx, ac: AbortController, logs: string[], timeoutMs: number): Promise<RunResult> {
    const { code, args } = journal.header;
    let stopped = false;
    const t0 = performance.now();
    let result: unknown;
    let shown: unknown; // the result as the model sees it
    let error: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    await runCtx.run(ctx, async () => {
      const api = buildApi((...a: unknown[]) => {
        if (!ac.signal.aborted) logs.push(a.map((x) => fmt(x)).join(" "));
      });
      try {
        const fn = compile([...Object.keys(api), "args"], code);
        const pending = Promise.resolve(fn(...Object.values(api), args)).then((v) => settle(v));
        pending.catch(() => {}); // after a timeout its rejection is expected and must not crash the server
        result = await Promise.race([
          pending,
          new Promise((_, reject) => {
            ac.signal.addEventListener("abort", () => reject(ac.signal.reason), { once: true });
            timer = setTimeout(() => {
              const e = new Error(`timeout after ${timeoutMs}ms; script cancelled and its processes killed`);
              ac.abort(e);
            }, timeoutMs);
          }),
        ]);
      } catch (e: any) {
        // The whole message (it may carry hints) plus where in the script it happened; frames of this server are noise.
        // The engine puts two lines before the script's first one.
        const frames = String(e?.stack ?? "").split("\n").flatMap((l) => {
          const m = e instanceof SyntaxError ? null : l.match(/^\s+at .*?([\w-]+\.js):(\d+):(\d+)\)?$/);
          return m && !l.includes("/") ? [`    at ${m[1]}:${Number(m[2]) - 2}:${m[3]}`] : [];
        }).slice(0, 2);
        error = [String(e), ...frames].join("\n");
      } finally {
        clearTimeout(timer);
        stopped = ac.signal.aborted;
        await new Promise((done) => setImmediate(done)); // rejections nobody handled are announced after a tick
        if (!error) {
          for (const what of ctx.pending.values()) {
            if (!what.startsWith("sleep(")) ctx.warnings.add(`${what} was cancelled: the script returned without awaiting it`);
          }
        }
        for (const p of ctx.pending.keys()) p.catch(() => {});
        if (!ac.signal.aborted) ac.abort(new Error("script already returned; background work cancelled"));
        killAll(ctx);
        active.delete(ctx);
      }
    });

    const ms = Math.round(performance.now() - t0);
    const kept = journal.finish(!error, stopped || ms > 5000);
    const resume =
      (journal.replayed ? `(resumed: ${journal.replayed} finished calls were not repeated)\n` : "") +
      (kept ? `(to continue without repeating finished calls: run_script({resume: "${journal.id}"}), with code too if the script needs a fix)\n` : "");
    const did = ctx.effects.slice(-10).map((e) => `${e.label}${e.done ? "" : " (did not finish; it may have had effect)"}`);
    const notes =
      (error && did.length ? `--- already ran (do not repeat blindly) ---\n${did.join("\n")}\n` : "") +
      (ctx.warnings.size ? `--- warnings ---\n${[...ctx.warnings].slice(0, 10).join("\n")}\n` : "");
    const { images, lift } = lifter((bytes, ext) => spill(bytes, undefined, ext));
    if (!error && result !== null && typeof result === "object" && !(result instanceof Error)) {
      try {
        shown = plain(result, [], lift);
      } catch {
        shown = result; // fmt has its own fallback
      }
    } else shown = result;
    const render = (show: (v: unknown) => string) => redact(
      (logs.length ? `--- logs ---\n${logs.join("\n")}\n` : "") +
      (error ? `--- error ---\n${error}\n` : `--- result ---\n${shown === undefined ? "(undefined)" : show(shown)}\n`) +
      notes);
    let out = render((v) => fmt(v));
    if (out.length > maxOutput) {
      // Indented in the file: one-line JSON is useless to grep or read by lines.
      const file = spill(render((v) => fmt(v, 1)));
      // Keep the end too: errors and the last lines of a log are there.
      const tail = Math.floor(maxOutput / 4);
      // The value itself is the cheapest way to look again: the next script filters it, nothing is read or parsed.
      const whole = !error && result !== undefined && fmt(shown).length > maxOutput / 2;
      if (whole) state.last = result;
      const where = [whole && "whole result in state.last: filter it in the next script, don't rerun", file && `full output in ${file}`].filter(Boolean).join("; ") || "return less";
      out = `${out.slice(0, maxOutput - tail)}\n…[${out.length - maxOutput} of ${out.length} chars cut; ${where}]…\n${out.slice(-tail)}`;
    }
    return { text: `${out}${resume}(${ms}ms)`, isError: !!error, images };
  }

  // The client is closing the server: stop every run, so no process is left behind.
  function stopAll() {
    for (const [ctx, ac] of active) {
      ac.abort(new Error("the code-mode server stopped"));
      killAll(ctx);
    }
  }

  // A failed call the script did not await: without this it would answer as if all had worked.
  function onUnhandled(e: any) {
    const only = active.size === 1 ? [...active.keys()][0] : undefined;
    if (only && !only.signal.aborted) only.warnings.add(`a call that was not awaited failed: ${e?.message ?? e}`);
    else console.error(`code-mode: unhandled rejection: ${e}`);
  }

  return { run, runOrDetach, status, onUnhandled, stopAll, loadScripts, saveScript, helperDocs, maxOutput };
}
