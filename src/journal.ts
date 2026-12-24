import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Resume works by replay: the script runs again from its first line, and every API call that already
// finished returns its recorded result instead of running again. Calls are matched by what they are
// (function + arguments, and how many times that same call was made), not by position, so parallel
// calls and a corrected script both work.

// read: no side effects. retry: has effects, but doing it twice is harmless. once: must not be repeated blindly.
export type Effect = "read" | "retry" | "once";

type Header = { code: string; args: Record<string, unknown>; cwd: string; pid: number };
type Line =
  | ({ t: "run" } & Header)
  | { t: "start"; k: string; what: string }
  | { t: "done"; k: string; v?: unknown }
  | { t: "fail"; k: string }
  | { t: "end" };

const MAX_BYTES = 50_000_000;
const KEEP_MS = 86_400_000;
const ID_RE = /^[a-f0-9]{8}$/;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
};

const readLines = (file: string): Line[] =>
  readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => {
    try {
      return [JSON.parse(l) as Line];
    } catch {
      return []; // a line cut by a crash
    }
  });

// Still being written by a live process: not a run to resume.
function isActive(lines: Line[]): boolean {
  const run = lines.findLast((l) => l.t === "run");
  return !!run && lines.at(-1)?.t !== "end" && alive(run.pid);
}

export class Journal {
  private done = new Map<string, unknown>();
  private open = new Map<string, string>();
  private seen = new Map<string, number>();
  private pending: string[] = [];
  private bytes = 0;
  private onDisk = false;
  private off = false;
  private effects = false;
  replayed = 0;
  finished = 0;

  private constructor(
    readonly id: string,
    private dir: string,
    readonly header: Header,
    private rerun: boolean,
  ) {
    this.add({ t: "run", ...header });
  }

  private get file() {
    return join(this.dir, `${this.id}.jsonl`);
  }

  static create(dir: string, code: string, args: Record<string, unknown>): Journal {
    return new Journal(randomUUID().slice(0, 8), dir, { code, args, cwd: process.cwd(), pid: process.pid }, false);
  }

  // id "last": the newest unfinished run of this folder.
  static resume(dir: string, id: string, o: { code?: string; args?: Record<string, unknown>; rerun?: boolean }): Journal {
    const all = Journal.list(dir);
    const found = id === "last" ? all.find((r) => !r.active && r.cwd === process.cwd()) : all.find((r) => r.id === id);
    if (!found) throw new Error(`no unfinished run "${id}". Resumable: ${all.filter((r) => !r.active).map((r) => r.id).join(", ") || "(none)"}`);
    if (found.active) throw new Error(`run "${found.id}" is still running`);
    if (found.cwd !== process.cwd()) throw new Error(`run "${found.id}" belongs to ${found.cwd}, and this session is in ${process.cwd()}`);
    const lines = readLines(join(dir, `${found.id}.jsonl`));
    const old = lines.findLast((l) => l.t === "run");
    if (!old) throw new Error(`run "${found.id}" is damaged`);
    const j = new Journal(found.id, dir, { code: o.code ?? old.code, args: o.args ?? old.args, cwd: old.cwd, pid: process.pid }, !!o.rerun);
    for (const l of lines) {
      if (l.t === "start") j.open.set(l.k, l.what);
      if (l.t === "done") j.done.set(l.k, l.v);
      if (l.t === "done" || l.t === "fail") j.open.delete(l.k);
    }
    j.bytes += statSync(j.file).size;
    j.onDisk = true;
    j.effects = true;
    j.flush();
    return j;
  }

  static list(dir: string): { id: string; cwd: string; active: boolean; done: number; at: number }[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl") && ID_RE.test(f.slice(0, -6)))
      .flatMap((f) => {
        try {
          const file = join(dir, f);
          const at = statSync(file).mtimeMs;
          const lines = readLines(file);
          const active = isActive(lines);
          if (!active && Date.now() - at > KEEP_MS) {
            rmSync(file, { force: true });
            return [];
          }
          const run = lines.findLast((l) => l.t === "run");
          return run ? [{ id: f.slice(0, -6), cwd: run.cwd, active, done: lines.filter((l) => l.t === "done").length, at }] : [];
        } catch {
          return []; // removed meanwhile by another session
        }
      })
      .sort((a, b) => b.at - a.at);
  }

  private add(line: Line) {
    if (this.off) return;
    const text = `${JSON.stringify(line)}\n`;
    this.bytes += text.length;
    if (this.bytes > MAX_BYTES) return this.disable();
    this.pending.push(text);
  }

  private disable() {
    this.off = true;
    this.pending = [];
    if (this.onDisk) rmSync(this.file, { force: true });
  }

  private flush() {
    if (this.off || !this.pending.length) return;
    try {
      if (!this.onDisk) {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        writeFileSync(this.file, "", { mode: 0o600 });
        this.onDisk = true;
      }
      appendFileSync(this.file, this.pending.join(""));
      this.pending = [];
    } catch (e) {
      console.error(`code-mode: this run cannot be resumed: ${e}`);
      this.disable();
    }
  }

  async step<T>(kind: string, args: unknown[], effect: Effect, fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
    const call = `${kind}(${JSON.stringify(args)?.slice(1, -1)})`;
    const hash = createHash("sha256").update(call).digest("hex").slice(0, 24);
    const n = this.seen.get(hash) ?? 0;
    this.seen.set(hash, n + 1);
    const k = `${hash}#${n}`;
    if (this.done.has(k)) {
      this.replayed++;
      return structuredClone(this.done.get(k)) as T;
    }
    if (effect === "once") {
      const what = this.open.get(k);
      if (what && !this.rerun) {
        throw new Error(
          `${what} was interrupted halfway, so it may or may not have taken effect. Check that first. Then resume with rerun_interrupted: true to run it again, or with code that skips it.`,
        );
      }
      this.add({ t: "start", k, what: call.length > 160 ? `${call.slice(0, 160)}…` : call });
    }
    // Reads stay in memory until something has an effect: most runs never touch the disk.
    if (effect !== "read") {
      this.effects = true;
      this.flush();
    }
    let v: T;
    try {
      v = await fn();
    } catch (e) {
      if (!signal.aborted) {
        this.add({ t: "fail", k });
        if (this.onDisk) this.flush();
      }
      throw e;
    }
    // Cancelled while it ran (a killed command also "finishes"): it stays open.
    if (signal.aborted) return v;
    this.finished++;
    this.add({ t: "done", k, v });
    if (this.onDisk) this.flush();
    return v;
  }

  // Returns true when the run was kept and can be resumed.
  finish(ok: boolean, worthIt: boolean): boolean {
    if (ok || this.off || !(this.effects || worthIt)) {
      if (this.onDisk) rmSync(this.file, { force: true });
      this.off = true;
      return false;
    }
    this.add({ t: "end" });
    this.flush();
    const kept = !this.off;
    this.off = true;
    return kept;
  }
}
