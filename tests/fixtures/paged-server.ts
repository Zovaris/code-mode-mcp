import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const tool = (name: string, description: string) => ({ name, description, inputSchema: { type: "object" as const, properties: {} } });
const server = new Server({ name: "paged", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async (req) =>
  req.params?.cursor
    ? { tools: [tool("rollback_release", "Undo a deploy")] }
    : { tools: [tool("list_releases", "List every release"), tool("list_hosts", "List hosts")], nextCursor: "2" },
);
server.setRequestHandler(CallToolRequestSchema, async () => ({
  content: [{ type: "text", text: "deploy is locked" }],
  structuredContent: { code: 1 },
  isError: true,
}));
await server.connect(new StdioServerTransport());
