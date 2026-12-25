// An MCP server that only offers tools. It adds a line to the file it is given when it starts and
// for each request it has no answer to, such as prompts/list.
import { appendFileSync } from "node:fs";
import process from "node:process";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";

const log = (line) => appendFileSync(process.argv[2], `${line}\n`);

const server = new Server(
  { name: "fixture-tools", version: "0.0.1" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "search", inputSchema: { type: "object" } }],
}));

server.fallbackRequestHandler = async ({ method }) => {
  log(method);
  throw new McpError(ErrorCode.MethodNotFound, "Method not found");
};

log("started");
await server.connect(new StdioServerTransport());
