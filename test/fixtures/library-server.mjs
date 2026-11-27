// A prompt library with several prompts, for loading prompts by name in plain words.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const prompts = {
  "implement-feature": "Implement the feature with TDD.",
  // Close enough to each other that a loose name can't tell them apart.
  "write-tests": "Write tests.",
  "test-writing": "Teach test writing.",
  "create-prompt": "Interview me, then write a prompt.",
  "code-review": "Review the code.",
};

const server = new Server(
  { name: "fixture-library", version: "0.0.1" },
  { capabilities: { prompts: {} } },
);

server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: Object.keys(prompts).map((name) => ({ name, arguments: [] })),
}));

server.setRequestHandler(GetPromptRequestSchema, async (request) => ({
  messages: [{ role: "user", content: { type: "text", text: prompts[request.params.name] ?? "" } }],
}));

await server.connect(new StdioServerTransport());
