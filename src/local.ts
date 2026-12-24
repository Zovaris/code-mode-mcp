import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { glob as tinyglob } from "tinyglobby";
import { callable, known, warn } from "./call.ts";
import { checkCancelled, currentSignal, killTree, track } from "./context.ts";

export const abs = (p: string) => resolve(process.cwd(), p.replace(/^~(?=\/|$)/, homedir()));

export type ShResult = { code: number; stdout: string; stderr: string };

function collect(cmd: string, args: string[], opts: { cwd?: string; timeout?: number } = {}): Promise<ShResult> {
  checkCancelled();
  return new Promise((done, fail) => {
    const p = spawn(cmd, args, { cwd: opts.cwd ?? process.cwd(), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    track(p);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    p.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    p.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(p);
    }, opts.timeout ?? 120_000);
    p.once("error", (e) => {
      clearTimeout(timer);
      fail(e);
    });
    p.once("close", (code) => {
      clearTimeout(timer);
      if (timedOut) stderr += `\n[killed after ${opts.timeout ?? 120_000}ms]`;
      done({ code: code ?? 137, stdout, stderr });
    });
  });
}

export type ShOpts = { cwd?: string; timeout?: number; check?: boolean };
export const sh = callable("sh", async (cmd: string, opts: ShOpts = {}): Promise<ShResult> => {
  known("sh", opts, ["cwd", "timeout", "check"]);
  const r = await collect("/bin/bash", ["-c", cmd], { cwd: opts.cwd ? abs(opts.cwd) : undefined, timeout: opts.timeout });
  if (opts.check && r.code !== 0) throw new Error(`sh exit ${r.code}: ${r.stderr.trim() || r.stdout.trim()}`);
  return r;
}, "once");

export const sleep = callable("sleep", (ms: number) =>
  new Promise<void>((done, fail) => {
    const signal = currentSignal();
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      fail(signal.reason);
    }, { once: true });
  }));

// High, because a list costs no context until the script returns it. A default limit the script did not ask for must be told, or its counts are wrong.
function cut<T>(name: string, all: T[], limit: number | undefined, standard: number): T[] {
  if (limit === undefined && all.length > standard) warn(`${name} returned the first ${standard} of ${all.length}; pass {limit} for more`);
  return all.slice(0, limit ?? standard);
}

export const fs = {
  read: callable("fs.read", async (path: string, opts: { offset?: number; limit?: number } = {}) => {
    known("fs.read", opts, ["offset", "limit"]);
    const text = await readFile(abs(path), "utf8");
    if (opts.offset === undefined && opts.limit === undefined) return text;
    const start = Math.max(0, (opts.offset ?? 1) - 1);
    return text.split("\n").slice(start, opts.limit ? start + opts.limit : undefined).join("\n");
  }),
  write: callable("fs.write", async (path: string, content: string) => {
    const p = abs(path);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, content);
    return true;
  }, "retry"),
  edit: callable("fs.edit", async (path: string, oldStr: string, newStr: string, opts: { all?: boolean } = {}) => {
    known("fs.edit", opts, ["all"]);
    const p = abs(path);
    const text = await readFile(p, "utf8");
    const n = text.split(oldStr).length - 1;
    if (n === 0) throw new Error(`edit: text not found in ${path}`);
    if (n > 1 && !opts.all) throw new Error(`edit: ${n} matches in ${path}; pass {all:true}`);
    await writeFile(p, opts.all ? text.split(oldStr).join(newStr) : text.replace(oldStr, () => newStr));
    return n;
  }, "once"),
  exists: callable("fs.exists", async (path: string) => {
    return existsSync(abs(path));
  }),
  glob: callable("fs.glob", async (pattern: string, opts: { cwd?: string; limit?: number } = {}) => {
    known("fs.glob", opts, ["cwd", "limit"]);
    const files = await tinyglob(pattern, {
      cwd: opts.cwd ? abs(opts.cwd) : process.cwd(),
      onlyFiles: true,
      dot: true,
      ignore: ["**/node_modules/**", "**/.git/**"],
    });
    return cut("fs.glob", files.sort(), opts.limit, 20_000);
  }),
};

// ripgrep when available (fast, honors .gitignore); otherwise plain grep -r, so grep() never silently returns [].
let rgAvailable: boolean | undefined;
export const hasRipgrep = () => (rgAvailable ??= spawnSync("rg", ["--version"]).status === 0);

export type GrepOpts = { path?: string; glob?: string; ignoreCase?: boolean; limit?: number; filesOnly?: boolean };
export type GrepHit = { file: string; line: number; text: string };

export const grep = callable("grep", async (pattern: string, opts: GrepOpts = {}): Promise<GrepHit[] | string[]> => {
  known("grep", opts, ["path", "glob", "ignoreCase", "limit", "filesOnly"]);
  const target = opts.path ? abs(opts.path) : ".";
  let cmd: string;
  let args: string[];
  if (hasRipgrep()) {
    cmd = "rg";
    args = ["--no-heading", "--with-filename", "--color=never", opts.filesOnly ? "-l" : "-n"];
    if (opts.ignoreCase) args.push("-i");
    if (opts.glob) args.push("-g", opts.glob);
    args.push("-e", pattern, target);
  } else {
    cmd = "grep";
    args = ["-rHE", "--exclude-dir=node_modules", "--exclude-dir=.git", opts.filesOnly ? "-l" : "-n"];
    if (opts.ignoreCase) args.push("-i");
    if (opts.glob) args.push(`--include=${opts.glob}`);
    args.push("-e", pattern, target);
  }
  const r = await collect(cmd, args);
  // Both exit 1 when nothing matches; 2 means a real error (bad regex, missing path).
  if (r.code > 1) throw new Error(`grep: ${r.stderr.trim() || `exit ${r.code}`}`);
  const all = r.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => l.replace(/^\.\//, "").replace(`${process.cwd()}/`, ""));
  const lines = cut("grep", all, opts.limit, 10_000);
  if (opts.filesOnly) return lines;
  return lines.map((l) => {
    const m = l.match(/^(.*?):(\d+):(.*)$/);
    return m ? { file: m[1] ?? "", line: Number(m[2]), text: m[3] ?? "" } : { file: "", line: 0, text: l };
  });
});

// The runtime's own fetch, stopped with the script. The body is read here so the response can be recorded;
// an event stream may never end, so it is refused.
type Saved = { status: number; statusText: string; headers: [string, string][]; url: string; body: string };
const send = callable("fetch", async (url: string, init: RequestInit = {}): Promise<Saved> => {
  const signals = [currentSignal(), init.signal].filter((s) => !!s) as AbortSignal[];
  const res = await globalThis.fetch(url, { ...init, signal: signals.length ? AbortSignal.any(signals) : undefined });
  if (res.headers.get("content-type")?.includes("text/event-stream")) {
    await res.body?.cancel();
    throw new Error("fetch: event streams are not supported; use sh with curl --max-time");
  }
  const body = Buffer.from(await res.arrayBuffer()).toString("base64");
  return { status: res.status, statusText: res.statusText, headers: [...res.headers], url: res.url, body };
}, (_url, init) => (/^(get|head)$/i.test(init?.method ?? "GET") ? "read" : "once"));

export async function fetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const to = await input;
  const own = to instanceof Request
    ? { method: to.method, headers: Object.fromEntries(to.headers), body: to.body ? await to.arrayBuffer() : undefined, signal: to.signal }
    : {};
  const r = await send(to instanceof Request ? to.url : String(to), { ...own, ...init });
  const body = [204, 205, 304].includes(r.status) ? null : Buffer.from(r.body, "base64");
  const res = new Response(body, { status: r.status, statusText: r.statusText, headers: r.headers });
  Object.defineProperty(res, "url", { value: r.url });
  return res;
}
