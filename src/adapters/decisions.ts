import { BackendError, errorFromFetch, errorFromStatus } from "model-backends";
import type { Adapter } from "model-backends";
import type { RoutedInput } from "../types.ts";

interface DecisionsReply {
  answers?: unknown;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/**
 * Decision models on OpenRouter's Decisions API, such as TypeSafe Jev. They answer typed
 * questions with probabilities instead of writing text, so they only make routing decisions.
 * The answers come back as one JSON text event for the router to read.
 */
export const decisionsAdapter: Adapter = async function* (backend, input) {
  // The engine passes a RoutedInput; the package's Adapter type only knows GenerateInput.
  const { decision } = input as Partial<RoutedInput>;
  if (!decision) {
    throw new BackendError("bad_request", `${backend.label} only makes routing decisions`);
  }
  const apiKey = backend.apiKeyEnv ? process.env[backend.apiKeyEnv] : undefined;
  if (!apiKey) throw new BackendError("auth", `${backend.apiKeyEnv} is not set`);

  try {
    const response = await fetch(`${backend.baseUrl}/decisions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        // Extras go first so they can add fields but never replace the ones below.
        ...backend.extraBody,
        model: backend.model,
        state: decision.state,
        questions: decision.questions,
      }),
      signal: input.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw errorFromStatus(response.status, text, response.headers.get("retry-after"));
    }
    let reply: DecisionsReply;
    try {
      reply = JSON.parse(text) as DecisionsReply;
    } catch {
      throw new BackendError("unavailable", "The decision model's reply was not JSON");
    }
    yield { type: "text", text: JSON.stringify(reply.answers ?? {}) };
    yield {
      type: "usage",
      inputTokens: reply.usage?.input_tokens ?? 0,
      outputTokens: reply.usage?.output_tokens ?? 0,
    };
  } catch (error) {
    throw errorFromFetch(error, input.signal);
  }
};
