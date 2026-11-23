// A minimal MCP server with the same prompt surface as a prompt library.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
  { name: "fixture-prompts", version: "0.0.1" },
  { capabilities: { prompts: {} } },
);

server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: [
    {
      name: "code-review",
      description: "Review code",
      arguments: [{ name: "focus", required: false }],
    },
  ],
}));

server.setRequestHandler(GetPromptRequestSchema, async (request) => ({
  messages: [
    {
      role: "user",
      content: {
        type: "text",
        text: `Review with focus on ${request.params.arguments?.focus ?? "everything"}.`,
      },
    },
  ],
}));

await server.connect(new StdioServerTransport());
