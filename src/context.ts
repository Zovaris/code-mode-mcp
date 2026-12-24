import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import type { Journal } from "./journal.ts";

// Every run_script call runs inside its own context. When the run ends or times out, the
// signal aborts: API calls made after that throw, and every child process it started is killed.
export type RunCtx = {
  signal: AbortSignal;
  procs: Set<ChildProcess>;
  pending: Map<Promise<unknown>, string>; // API calls still running, by what they are
  effects: { label: string; done: boolean }[]; // calls that may have changed something
  warnings: Set<string>;
  journal?: Journal; // finished calls, so a run that did not finish can be resumed
};

export const newCtx = (signal: AbortSignal, journal?: Journal): RunCtx => ({ signal, journal, procs: new Set(), pending: new Map(), effects: [], warnings: new Set() });

export const runCtx = new AsyncLocalStorage<RunCtx>();

export function currentSignal(): AbortSignal | undefined {
  return runCtx.getStore()?.signal;
}

export function checkCancelled(): void {
  const signal = currentSignal();
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("cancelled");
}

export function track(p: ChildProcess): void {
  const ctx = runCtx.getStore();
  if (!ctx) return;
  ctx.procs.add(p);
  p.once("exit", () => ctx.procs.delete(p));
}

// Processes are spawned detached so each one leads its own group; killing -pid takes its children too.
export function killTree(p: ChildProcess): void {
  if (p.exitCode !== null || p.signalCode !== null) return;
  try {
    if (p.pid) process.kill(-p.pid, "SIGKILL");
  } catch {
    p.kill("SIGKILL");
  }
}

export function killAll(ctx: RunCtx): void {
  for (const p of ctx.procs) killTree(p);
  ctx.procs.clear();
}
