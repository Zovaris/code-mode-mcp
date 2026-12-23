import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "echo", version: "1.0.0" });
server.registerTool("echo", { description: "Echo text back. Second sentence.", inputSchema: { text: z.string(), times: z.number().optional() } }, async ({ text, times }) => ({
  content: [{ type: "text", text: JSON.stringify({ echoed: text.repeat(times ?? 1) }) }],
}));
server.registerTool("fail", { description: "Always fails", inputSchema: {} }, async () => ({
  content: [{ type: "text", text: "boom" }],
  isError: true,
}));
// "hidden" answers but is not listed, like the old tool names some servers keep accepting.
const handlers = (server.server as any)._requestHandlers as Map<string, (req: any, extra: any) => Promise<any>>;
const callTool = handlers.get("tools/call");
handlers.set("tools/call", async (req, extra) =>
  req.params.name === "hidden"
    ? { content: [{ type: "text", text: "Input validation error: bad id" }], isError: true }
    : callTool?.(req, extra),
);
await server.connect(new StdioServerTransport());
