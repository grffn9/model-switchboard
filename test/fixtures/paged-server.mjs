// An MCP server that lists its prompts one per page. Given "hang", it lists them all at once, then
// never answers for them again, as a server that got stuck once it had connected. Given "no-text",
// it lists them but never returns one's text.
import process from "node:process";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const names = ["first-page", "second-page"];
const hang = process.argv.includes("hang");
const noText = process.argv.includes("no-text");
let stuck = false;

const server = new Server(
  { name: "fixture-paged", version: "0.0.1" },
  { capabilities: { prompts: {} } },
);

server.setRequestHandler(ListPromptsRequestSchema, async (request) => {
  if (stuck) return new Promise(() => {});
  if (hang) {
    stuck = true;
    return { prompts: names.map((name) => ({ name })) };
  }
  const page = Number(request.params?.cursor ?? 0);
  const next = page + 1 < names.length ? String(page + 1) : undefined;
  return { prompts: [{ name: names[page] }], nextCursor: next };
});

server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  if (noText) return new Promise(() => {});
  const text = `This is ${request.params.name}.`;
  return { messages: [{ role: "user", content: { type: "text", text } }] };
});

await server.connect(new StdioServerTransport());
