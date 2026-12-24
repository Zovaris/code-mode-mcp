import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeRuntime, result, tmp } from "./helpers.ts";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("images are given as images, never as base64 text", async () => {
  const rt = await makeRuntime();
  const file = join(tmp(), "a.png");
  writeFileSync(file, Buffer.from(png, "base64"));
  const r = await rt.run(`return { note: "x", shots: [await image("${file}"), { type: "image", data: "${png}", mimeType: "image/png" }] }`, 5000);
  expect(result(r.text)).toEqual({ note: "x", shots: ["[image 1, shown below]", "[image 2, shown below]"] });
  expect(r.images).toEqual([{ type: "image", data: png, mimeType: "image/png" }, { type: "image", data: png, mimeType: "image/png" }]);
  const bg = await rt.runOrDetach(`await sleep(50); return image("${file}")`, 5000, {}, {}, 0);
  const id = bg.text.match(/"(\w+)"/)?.[1] ?? "";
  expect((await rt.status(id, { waitMs: 3000 })).images).toHaveLength(1);
});

test("what cannot be shown is saved or refused", async () => {
  const rt = await makeRuntime();
  const r = await rt.run('return [{ type: "audio", data: "aGk=", mimeType: "audio/wav" }, { type: "resource", resource: { uri: "x", blob: "aGk=", mimeType: "application/pdf" } }]', 5000);
  expect(r.images).toEqual([]);
  expect(readFileSync(r.text.match(/saved in (\S+\.pdf)\]/)?.[1] ?? "", "utf8")).toBe("hi");
  expect((await rt.run('return image("package.json")', 5000)).text).toContain("only PNG, JPEG, GIF and WebP");
});
