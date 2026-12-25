# Test fixtures

- `agent-stream/`: what each CLI prints in agent mode; see its own README.
- `claude-limit-errors.json`: Claude Code's limit messages, used by `test/engine.test.ts`. They are strings found in the Claude Code 2.1.350 program, since a used-up limit can't be reached on demand. `You've reached your Fable limit for this week. Switch models?`, `Fable limit reached` and every account-wide line appear there whole. Claude Code builds the Opus and Sonnet lines from `You've hit your ` and `Opus limit` or `Sonnet limit`, each of which appears there on its own.
- `prompt-server.mjs`, `library-server.mjs`, `folder-server.mjs`, `tools-server.mjs`, `silent-server.mjs`: small MCP servers for `test/mcp.test.ts`.
