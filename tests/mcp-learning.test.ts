import { expect, test } from "bun:test";
import { sig } from "../src/mcp.ts";

test("signatures show constants, so union options can be told apart", () => {
  const option = (type: string) => ({ type: "object", properties: { type: { type: "string", const: type } }, required: ["type"] });
  expect(sig({ properties: { view: { anyOf: [option("all"), option("mine")] } } })).toBe('view?: {type: "all"}|{type: "mine"}');
});
