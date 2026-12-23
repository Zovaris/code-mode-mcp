import { describe, expect, test } from "bun:test";
import { mergeShape, shapeOf, showShape } from "../src/shape.ts";

const show = (...vs: unknown[]) => showShape(vs.map((v) => shapeOf(v)).reduce(mergeShape));

describe("shape", () => {
  test("shows field names and nesting", () => {
    expect(show({ issues: [{ id: "A", labels: ["x"], state: { name: "Done" } }], next: null })).toBe(
      "{issues: [{id, labels: [string], state: {name}}], next}",
    );
  });
  test("joins fields across items and responses", () => {
    expect(show([{ id: 1 }, { id: 2, due: "x" }])).toBe("[{id, due}]");
    expect(show({ a: null, list: [] }, { a: { b: 1 }, list: [{ c: 1 }] })).toBe("{a: {b}, list: [{c}]}");
  });
  test("never stores values or keys that are data", () => {
    const s = JSON.stringify(shapeOf({ title: "secret", byMail: { "ana@x.com": 1 }, many: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, i])) }));
    expect(s).not.toContain("secret");
    expect(s).not.toContain("ana@");
    expect(s).not.toContain("k5");
  });
  test("a map keyed by data stays a map after merging", () => {
    expect(show({ m: { "a@b": 1 } }, { m: { plain: 1 } })).toBe("{m}");
  });
  test("handles field names that exist on Object.prototype", () => {
    expect(show({ a: 1 }, { constructor: { x: 1 } })).toBe("{a, constructor: {x}}");
  });
});
