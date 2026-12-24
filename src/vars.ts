import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { callable } from "./call.ts";
import { type Layer, readJson } from "./layers.ts";

// Values that scripts share and that outlive the session: <layer>/vars.json. config.json is what the user
// writes by hand; this is what scripts write. Plain text on disk, so not a place for secrets.
export function createVars(layers: Layer[], dirFor: (scope?: "global" | "project") => string) {
  const read = (dir: string): Record<string, unknown> => readJson(join(dir, "vars.json")) ?? {};
  const all = () => Object.assign({}, ...layers.map((l) => read(l.dir)));
  return {
    all: callable("vars.all", async () => all()),
    get: callable("vars.get", async (name: string, fallback?: unknown) => {
      const v = all();
      return Object.hasOwn(v, name) ? v[name] : fallback;
    }),
    // undefined deletes it.
    set: callable("vars.set", async (name: string, value: unknown, o: { scope?: "global" | "project" } = {}) => {
      if (typeof name !== "string" || !name) throw new Error("vars.set(name, value): name must be text");
      const dir = dirFor(o.scope);
      const next = Object.fromEntries([...Object.entries(read(dir)).filter(([k]) => k !== name), [name, value]]);
      mkdirSync(dir, { recursive: true });
      const part = join(dir, `vars.json.${process.pid}.tmp`);
      writeFileSync(part, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      renameSync(part, join(dir, "vars.json"));
      return value;
    }, "retry"),
  };
}
