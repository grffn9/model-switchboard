import type { RoutedBackend } from "./types.ts";

/**
 * How long a local server's missing model is skipped, and how often a local server's model list
 * is read again. A model is there as soon as it's pulled, so this is short.
 */
export const LOCAL_MODEL_RECHECK_MS = 60_000;

/** The server that uses each port by default, so a message can name it. */
const DEFAULT_PORTS: Record<string, string> = { "11434": "Ollama", "1234": "LM Studio" };

/** Why a local backend can't run its model: its server doesn't have it. */
export function missingLocalModel(backend: Pick<RoutedBackend, "baseUrl" | "model">): string {
  const url = new URL(backend.baseUrl ?? "http://localhost");
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const server = DEFAULT_PORTS[port] ?? `The local server on port ${port}`;
  return `${server} doesn't have ${backend.model}`;
}
