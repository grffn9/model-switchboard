/**
 * What autopilot and the app orchestrator share for handing work to models: a tool-free question
 * to the best model that isn't from a maker you name, and one turn of an agent-mode session.
 */
import type { Engine } from "./engine.ts";
import type { SessionStore } from "./sessions.ts";
import type { ChatMessage, Effort, FailureKind } from "./types.ts";

/** Which company made a model, read from its id, so a judgement can come from somewhere else. */
const MAKERS: [RegExp, string][] = [
  [/claude|fable|opus|sonnet|haiku/i, "Anthropic"],
  [/gpt|codex|(^|\/)o\d/i, "OpenAI"],
  [/gemini|gemma/i, "Google"],
  [/grok/i, "xAI"],
  [/mistral|codestral|devstral|magistral/i, "Mistral"],
  [/deepseek/i, "DeepSeek"],
  [/llama/i, "Meta"],
  [/qwen/i, "Qwen"],
  [/kimi|moonshot/i, "Moonshot"],
  [/(^|\/)mai-|microsoft\//i, "Microsoft"],
];

/** A model's maker, or the model id itself when it isn't one we know, so it matches only itself. */
export function modelMaker(model: string): string {
  return MAKERS.find(([pattern]) => pattern.test(model))?.[1] ?? model.toLowerCase();
}

/** Models that answer, or run out of time, before autopilot gives up on an answer. */
const MAX_ASKED = 3;

/** How long one model may take over one question, unless the caller says otherwise. */
export const ASK_TIMEOUT_MS = 3 * 60_000;

/**
 * The effort a question runs at. Left to the prompt's length it would be the highest there is, at
 * which Claude models spent the whole limit thinking about a diff and never answered.
 */
const ASK_EFFORT: Effort = "high";

/** The effort once a model has run out of time on the question. */
const ASK_EFFORT_AFTER_TIMEOUT: Effort = "medium";

/**
 * Failures that mean a model couldn't take the question at all, such as one your plan doesn't
 * include: it is skipped rather than counted as a try.
 */
const REFUSALS: FailureKind[] = ["unavailable", "rate_limit", "auth"];

export type Answer<T> = { result: T; label: string } | { why: string };

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Each backend's label and model id, by backend id. */
export function backendModels(
  engine: Pick<Engine, "status">,
): Map<string, { label: string; model: string }> {
  return new Map(
    engine
      .status()
      .backends.map((backend) => [backend.id, { label: backend.label, model: backend.model }]),
  );
}

/**
 * Asks models for a tool-free answer, best ranked for a quality code task first and none by a
 * maker in `avoid`, until one finishes a reply that `accept` takes. Returns what it took and who
 * gave it, or why none did. `live` runs before each model is asked and may throw to stop. A model
 * gets `timeoutMs` to answer; one that takes longer is stopped, and counts as a try. The models
 * after it think less, and its maker's other models go to the back of the line, since they tend to
 * be as slow.
 */
export async function askModels<T>(
  engine: Pick<Engine, "route" | "run" | "status">,
  prompt: string,
  options: {
    accept: (text: string) => T | null;
    noAnswer: string;
    signal: AbortSignal;
    avoid?: Set<string>;
    live?: () => void;
    timeoutMs?: number;
  },
): Promise<Answer<T>> {
  const {
    accept,
    noAnswer,
    signal,
    avoid = new Set<string>(),
    live = () => {},
    timeoutMs = ASK_TIMEOUT_MS,
  } = options;
  const messages: ChatMessage[] = [{ role: "user", content: prompt }];
  const hints = { task: "code" as const, priority: "quality" as const };
  let candidates;
  try {
    const decision = await engine.route(
      { messages, hints: { ...hints, useDecisionModel: false } },
      signal,
    );
    candidates = decision.candidates;
  } catch (error) {
    return { why: `no model could take it (${message(error)})` };
  }
  const models = backendModels(engine);
  const makerOf = (id: string) => modelMaker(models.get(id)?.model ?? id);
  const others = candidates.filter((candidate) => !avoid.has(makerOf(candidate.id)));
  if (!others.length) {
    return {
      why: avoid.size
        ? `no model from a maker other than ${[...avoid].join(", ")} is available`
        : "no model is available",
    };
  }
  let asked = 0;
  /** Makers with a model that ran out of time. */
  const slow = new Set<string>();
  while (others.length && asked < MAX_ASKED) {
    live();
    const quicker = others.findIndex((candidate) => !slow.has(makerOf(candidate.id)));
    const [candidate] = others.splice(Math.max(quicker, 0), 1) as [(typeof others)[number]];
    const effort = slow.size ? ASK_EFFORT_AFTER_TIMEOUT : ASK_EFFORT;
    let text = "";
    let finished = false;
    let started = false;
    let refused = false;
    // The model's own limit, beside the dashboard's: either stops it.
    const limit = AbortSignal.timeout(timeoutMs);
    for await (const event of engine.run(
      { messages, hints: { ...hints, backend: candidate.id, effort }, alone: true },
      AbortSignal.any([signal, limit]),
    )) {
      if (event.type === "attempt") started = true;
      if (event.type === "text") text += event.text;
      if (event.type === "done") finished = true;
      if (event.type === "error" && !text && event.kind && REFUSALS.includes(event.kind)) {
        refused = true;
      }
    }
    // A model that never ran, such as one an account-wide refusal paused, didn't take it either.
    if (!started && !text) refused = true;
    // Stopping the dashboard ends the question, not just this model's part in it.
    if (signal.aborted) break;
    // It never took the question, so the next model is asked in its place.
    if (refused) continue;
    asked += 1;
    const result = finished ? accept(text) : null;
    if (result !== null) return { result, label: candidate.label };
    if (!finished && limit.aborted) slow.add(makerOf(candidate.id));
  }
  return { why: noAnswer };
}

export interface AgentRun {
  reply: string;
  error: string | null;
  stopped: boolean;
}

/**
 * Sends one prompt to a held agent-mode session and waits for its reply. `started` is told each
 * backend that takes part, as it starts.
 */
export async function runAgentTurn(
  sessions: Pick<SessionStore, "send" | "follow" | "get">,
  sessionId: string,
  key: string,
  text: string,
  started: (backend: string) => void = () => {},
): Promise<AgentRun> {
  sessions.send(sessionId, { text }, key);
  for await (const event of sessions.follow(sessionId, 0)) {
    if (event.type === "attempt") started(event.backend);
  }
  const last = sessions.get(sessionId).messages.at(-1);
  if (last?.role !== "assistant") {
    return { reply: "", error: "The run ended early", stopped: true };
  }
  return {
    reply: last.content,
    error: last.error ?? null,
    stopped: last.stopped === true,
  };
}

/**
 * The first JSON object in a model's reply, such as one in a ```json fence, or null when there is
 * none that parses.
 */
export function jsonIn(text: string): Record<string, unknown> | null {
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n\s*```/i.exec(text)?.[1];
  for (const candidate of [fenced, text]) {
    if (!candidate) continue;
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start === -1 || end <= start) continue;
    try {
      const value: unknown = JSON.parse(candidate.slice(start, end + 1));
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return value as Record<string, unknown>;
      }
    } catch {
      // Not JSON: try the next place.
    }
  }
  return null;
}
