// An MCP server whose one prompt says which folder it was started in.
import process from "node:process";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
  { name: "fixture-folder", version: "0.0.1" },
  { capabilities: { prompts: {} } },
);

server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [{ name: "folder" }] }));

server.setRequestHandler(GetPromptRequestSchema, async () => ({
  messages: [{ role: "user", content: { type: "text", text: process.cwd() } }],
}));

await server.connect(new StdioServerTransport());
