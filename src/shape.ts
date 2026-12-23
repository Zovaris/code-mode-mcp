// What a proxied tool returns, learned from real responses: field names and nesting only, never values.
// It lets mcp.docs() show `-> {issues: [{id, title}]}` so the model does not guess field names.
export type Shape = string | { arr: Shape } | { obj: Record<string, Shape> };

const MAX_DEPTH = 4;
const MAX_KEYS = 40;
const SAMPLE = 20;
const FIELD = /^[A-Za-z_$][\w$]{0,40}$/;

export function shapeOf(v: unknown, depth = 0): Shape {
  if (v === null || v === undefined) return "null";
  if (typeof v !== "object") return typeof v;
  if (depth >= MAX_DEPTH) return Array.isArray(v) ? "array" : "object";
  if (Array.isArray(v)) return { arr: v.slice(0, SAMPLE).map((x) => shapeOf(x, depth + 1)).reduce(mergeShape, "null") };
  const entries = Object.entries(v);
  // Keys that are not field-like, or too many of them, mean a map keyed by data. Data is never stored.
  if (entries.length > MAX_KEYS || entries.some(([k]) => !FIELD.test(k))) return "object";
  return { obj: Object.fromEntries(entries.map(([k, x]) => [k, shapeOf(x, depth + 1)])) };
}

export function mergeShape(a: Shape, b: Shape): Shape {
  if (a === "null") return b;
  if (b === "null") return a;
  if (typeof a === "string" || typeof b === "string") {
    // "object" means a map keyed by data: it stays one, whatever other responses look like.
    if (a === "object" || b === "object") return "object";
    return typeof a === "string" ? b : a;
  }
  if ("arr" in a && "arr" in b) return { arr: mergeShape(a.arr, b.arr) };
  if ("obj" in a && "obj" in b) {
    const obj = { ...a.obj };
    for (const [k, v] of Object.entries(b.obj)) obj[k] = Object.hasOwn(obj, k) ? mergeShape(obj[k] as Shape, v) : v;
    return Object.keys(obj).length > MAX_KEYS ? "object" : { obj };
  }
  return a;
}

export function showShape(s: Shape): string {
  if (typeof s === "string") return s;
  if ("arr" in s) return s.arr === "null" ? "[]" : `[${showShape(s.arr)}]`;
  return `{${Object.entries(s.obj)
    .map(([k, v]) => (typeof v === "string" ? k : `${k}: ${showShape(v)}`))
    .join(", ")}}`;
}
