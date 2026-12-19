// An MCP server that needs a token, and whose error repeats a bad one, as some do.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import process from "node:process";
import { ListPromptsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const token = process.env.FIXTURE_TOKEN ?? "";
const server = new Server(
  { name: "fixture-token", version: "0.0.1" },
  { capabilities: { prompts: {} } },
);
server.setRequestHandler(ListPromptsRequestSchema, async () => {
  if (!token.startsWith("tok-")) throw new Error(`Rejected token ${token}`);
  return { prompts: [{ name: "secured" }] };
});
await server.connect(new StdioServerTransport());
