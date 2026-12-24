import { readFile } from "node:fs/promises";
import { callable } from "./call.ts";
import { abs } from "./local.ts";

// Images a script returns go to the model as images. As text they would be megabytes of base64.
export type ImageBlock = { type: "image"; data: string; mimeType: string };
const MAX_IMAGE = 5_000_000; // characters of base64: the usual limit of the models
const MAX_IMAGES = 10;
const MAGIC: [string, string][] = [["89504e47", "image/png"], ["ffd8ff", "image/jpeg"], ["47494638", "image/gif"], ["52494646", "image/webp"]];

function mimeOf(bytes: Uint8Array): string | undefined {
  const b = Buffer.from(bytes);
  const type = MAGIC.find(([start]) => b.toString("hex", 0, 8).startsWith(start))?.[1];
  return type === "image/webp" && b.toString("latin1", 8, 12) !== "WEBP" ? undefined : type;
}

// image("shot.png") or image(bytes): a block to return.
export const image = callable("image", async (from: string | Uint8Array | ArrayBuffer): Promise<ImageBlock> => {
  const bytes = typeof from === "string" ? await readFile(abs(from)) : new Uint8Array(from as ArrayBuffer);
  const mimeType = mimeOf(bytes);
  if (!mimeType) throw new Error("image: only PNG, JPEG, GIF and WebP can be shown");
  if (bytes.length * (4 / 3) > MAX_IMAGE) throw new Error(`image: ${(bytes.length / 1e6).toFixed(1)} MB is too big to show; make it smaller first`);
  return { type: "image", data: Buffer.from(bytes).toString("base64"), mimeType };
});

// Replaces MCP blocks that carry base64 with a short text: images are collected, the rest goes to a file.
export function lifter(save: (bytes: Buffer, ext: string) => string | undefined) {
  const images: ImageBlock[] = [];
  const lift = (v: any): string | undefined => {
    const inner = v.type === "resource" ? v.resource : v;
    const data = v.type === "resource" ? inner?.blob : v.type === "image" || v.type === "audio" ? v.data : undefined;
    const mimeType = inner?.mimeType;
    if (typeof data !== "string" || typeof mimeType !== "string") return undefined;
    if (MAGIC.some(([, m]) => m === mimeType) && data.length <= MAX_IMAGE && images.length < MAX_IMAGES) {
      images.push({ type: "image", data, mimeType });
      return `[image ${images.length}, shown below]`;
    }
    const bytes = Buffer.from(data, "base64");
    const file = save(bytes, mimeType.split("/")[1]?.replace(/\W.*$/, "") || "bin");
    return `[${mimeType}, ${bytes.length} bytes${file ? `, saved in ${file}` : ""}]`;
  };
  return { images, lift };
}
