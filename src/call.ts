import { checkCancelled, runCtx } from "./context.ts";

// read: no side effects. retry: has effects, but doing it twice is harmless. once: must not be repeated blindly.
export type Effect = "read" | "retry" | "once";

// Models forget to await: fs.write(p, fs.read(q)), { id: getId() }. Resolve promises wherever they are in plain data.
const isPlain = (x: object) => Array.isArray(x) || [Object.prototype, null].includes(Object.getPrototypeOf(x));

function holdsPromise(x: unknown, seen = new Set<unknown>()): boolean {
  if (x instanceof Promise) return true;
  if (x === null || typeof x !== "object" || seen.has(x) || !isPlain(x)) return false;
  seen.add(x);
  return Object.values(x).some((i) => holdsPromise(i, seen));
}

export async function settle(v: unknown, depth = 0): Promise<any> {
  const x: any = await v;
  if (depth > 20 || !holdsPromise(x)) return x;
  if (Array.isArray(x)) return Promise.all(x.map((i) => settle(i, depth + 1)));
  return Object.fromEntries(await Promise.all(Object.entries(x).map(async ([k, i]) => [k, await settle(i, depth + 1)])));
}

// Said to the model after the result, when it could otherwise trust something wrong.
export const warn = (text: string) => runCtx.getStore()?.warnings.add(text);

// An option we do not know would be ignored and the call would do something else than asked.
export function known(name: string, opts: unknown, allowed: string[]) {
  if (opts === undefined || opts === null) return;
  if (typeof opts !== "object") throw new Error(`${name}: options must be an object with ${allowed.join(", ")}`);
  const bad = Object.keys(opts).filter((k) => !allowed.includes(k));
  if (bad.length) throw new Error(`${name}: unknown option ${bad.join(", ")}. Options: ${allowed.join(", ")}`);
}

const label = (name: string, args: unknown[]) => {
  const shown = args.map((a) => (typeof a === "string" ? JSON.stringify(a.length > 80 ? `${a.slice(0, 80)}…` : a) : "…"));
  return `${name}(${shown.join(", ")})`;
};

// Wraps an API function: resolves its arguments, refuses to start once the run is cancelled, and keeps track of
// it, so the answer can tell which calls were left unfinished and, after a failure, which ones may already have
// changed something (effect).
export function callable<A extends unknown[], R>(name: string, fn: (...a: A) => Promise<R>, effect: Effect | ((...a: A) => Effect) = "read") {
  return (...raw: A): Promise<R> => {
    const ctx = runCtx.getStore();
    const self: { p?: Promise<R> } = {};
    const p = (async () => {
      try {
        const args = (await settle(raw)) as A;
        checkCancelled();
        const kind = typeof effect === "function" ? effect(...args) : effect;
        const go = async () => {
          if (kind === "read") return fn(...args);
          const entry = { label: label(name, args), done: false };
          ctx?.effects.push(entry);
          const out = await fn(...args);
          entry.done = true;
          return out;
        };
        return await go();
      } finally {
        // Here and not in p.finally(): a handler on p would hide that the script never awaited it.
        if (self.p) ctx?.pending.delete(self.p);
      }
    })();
    self.p = p;
    if (ctx?.signal.aborted) p.catch(() => {});
    else ctx?.pending.set(p, label(name, raw));
    return p;
  };
}
