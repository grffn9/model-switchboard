import type { Adapter, AdapterName } from "../types.ts";
import { anthropicAdapter } from "./anthropic.ts";
import { createCliAdapter } from "./cli.ts";
import { decisionsAdapter } from "./decisions.ts";
import { geminiAdapter } from "./gemini.ts";
import { openaiAdapter } from "./openai.ts";

export function defaultAdapters(): Record<AdapterName, Adapter> {
  const cli = createCliAdapter();
  return {
    copilot: cli,
    agy: cli,
    "claude-cli": cli,
    codex: cli,
    openai: openaiAdapter,
    gemini: geminiAdapter,
    anthropic: anthropicAdapter,
    decisions: decisionsAdapter,
  };
}
