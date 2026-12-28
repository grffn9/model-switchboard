/**
 * What autopilot and the app orchestrator share for handing work to models: a tool-free question
 * to the best model that isn't one you name, and one turn of an agent-mode session.
 */
import type { Engine } from "./engine.ts";
import type { SessionStore } from "./sessions.ts";
import { EFFORTS } from "./types.ts";
import type { CallTag, ChatMessage, Decision, Effort, FailureKind, RunHints } from "./types.ts";

/** Which company made a model, read from its id, since one maker's models tend to be as slow. */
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
 * The efforts questions run at. Left to the prompt's length it would be the highest there is, at
 * which Claude models spent the whole limit thinking about a diff and never answered.
 */
export const ASK_EFFORT = {
  /** An answer that decides what gets built or merged: a goal or app check, a plan or a rewrite. */
  decides: "high",
  /** A draft or a choice you read before anything comes of it: a goal, a charter or options. */
  youReview: "medium",
} as const satisfies Record<string, Effort>;

/** The next effort down, for once a model has run out of time on the question. */
function lowerEffort(effort: Effort): Effort {
  return EFFORTS[Math.max(EFFORTS.indexOf(effort) - 1, 0)] as Effort;
}

/** Part of a JSON Schema. */
export type Schema = Record<string, unknown>;

/**
 * An object in a reply's schema. Providers that hold a reply to a schema want every property
 * required and no others allowed, so one that may be missing is made `nullable` instead.
 */
export function objectSchema(properties: Record<string, Schema>): Schema {
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

/** A schema that also takes null. */
export function nullable(schema: Schema): Schema {
  return { anyOf: [schema, { type: "null" }] };
}

/**
 * Failures that mean a model couldn't take the question at all, such as one your plan doesn't
 * include: it is skipped rather than counted as a try.
 */
const REFUSALS: FailureKind[] = ["unavailable", "rate_limit", "auth"];

/**
 * What a model answered and who it was, by label and backend id, or why none did. `blocked` is set
 * when no model could be asked at all, so asking again finds the same until one is freed, such as
 * by a limit resetting.
 */
export type Answer<T> =
  { result: T; label: string; backend: string } | { why: string; blocked?: true };

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Each backend's label, model id and account, by backend id. */
export function backendModels(
  engine: Pick<Engine, "status">,
): Map<string, { label: string; model: string; account: string }> {
  return new Map(
    engine
      .status()
      .backends.map((backend) => [
        backend.id,
        { label: backend.label, model: backend.model, account: backend.account },
      ]),
  );
}

const ASK_HINTS = { task: "code" as const, priority: "quality" as const };

/** Reasons a model is out that `askable` names before it sums up the rest. */
const MAX_REASONS = 4;

/** Models `askable` names for each reason before it counts the rest. */
const MAX_NAMED = 2;

/** "A", "A and B", or "A, B and C". */
function listed(items: string[]): string {
  return items.length < 2
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** "an API key", "a password". */
function withArticle(noun: string): string {
  return `${/^[aeiou]/i.test(noun) ? "an" : "a"} ${noun}`;
}

/**
 * Why no model may take a question: the models that worked on it and those running the same model
 * on the same account as one that did, then what keeps each other model out.
 */
function noneFree(decision: Decision, built: string[], twins: string[]): string {
  const parts = ["no model is free to take it"];
  const who = [
    ...(built.length ? [`${listed(built)} worked on it`] : []),
    ...(twins.length
      ? [
          `${listed(twins)} ${twins.length === 1 ? "runs" : "run"} the same model on the same account`,
        ]
      : []),
  ];
  if (who.length) {
    const one = built.length + twins.length === 1;
    parts.push(
      `${who.join(" and ")}, so ${one ? "it" : "none of them"} may ${one ? "not " : ""}judge it`,
    );
  }
  const reasons = new Map<string, string[]>();
  for (const entry of decision.excluded) {
    reasons.set(entry.reason, [...(reasons.get(entry.reason) ?? []), entry.label]);
  }
  const ranked = [...reasons].sort((a, b) => b[1].length - a[1].length);
  const named = ranked.slice(0, MAX_REASONS).map(([reason, labels]) => {
    const more = labels.length - MAX_NAMED;
    const names =
      more > 0 ? `${labels.slice(0, MAX_NAMED).join(", ")} and ${more} more` : listed(labels);
    const holds =
      reason === "Not trusted with private data" && decision.privateReasons.length
        ? `, as it looks like it holds ${listed(decision.privateReasons.map(withArticle))}`
        : "";
    return `${reason}${holds} (${names})`;
  });
  const rest = ranked.slice(MAX_REASONS).reduce((sum, [, labels]) => sum + labels.length, 0);
  if (rest) named.push(`${rest} more for other reasons`);
  if (named.length) parts.push(`The others are out: ${named.join("; ")}`);
  return parts.join(". ");
}

/**
 * The models that may take a tool-free question, best ranked for a quality code task first, or why
 * none may. A model may not when it runs the same model on the same account as a backend in
 * `avoid`: the same model through another account, or another model, may.
 */
export async function askable(
  engine: Pick<Engine, "route" | "status">,
  prompt: string,
  avoid: Set<string>,
  signal: AbortSignal,
): Promise<{ candidates: Decision["candidates"] } | { why: string }> {
  const messages: ChatMessage[] = [{ role: "user", content: prompt }];
  let decision: Decision;
  try {
    decision = await engine.route(
      { messages, hints: { ...ASK_HINTS, useDecisionModel: false } },
      signal,
    );
  } catch (error) {
    return { why: `no model could take it (${message(error)})` };
  }
  const models = backendModels(engine);
  const key = (id: string) => {
    const backend = models.get(id);
    return backend ? `${backend.account}\n${backend.model}` : id;
  };
  const same = new Set([...avoid].map(key));
  const mayNot = (id: string) => avoid.has(id) || same.has(key(id));
  const candidates = decision.candidates.filter((candidate) => !mayNot(candidate.id));
  if (candidates.length) return { candidates };
  const label = (id: string) => models.get(id)?.label ?? id;
  const ids = decision.candidates.map((candidate) => candidate.id);
  const built = ids.filter((id) => avoid.has(id)).map(label);
  const twins = ids.filter((id) => !avoid.has(id)).map(label);
  return { why: noneFree(decision, built, twins) };
}

/**
 * Asks models for a tool-free answer, best ranked for a quality code task first and none that
 * `askable` rules out for `avoid`, until one finishes a reply that `accept` takes. Returns what it
 * took and who gave it, or why none did. It runs at `effort`, and `replySchema` holds the reply to
 * a JSON Schema on backends that can; the others go by the prompt, which must ask for the same
 * format. `live` runs before each model is asked and may throw to stop. A model gets `timeoutMs`
 * to answer; one that takes longer is stopped, and counts as a try. The models after it think a
 * level less, and its maker's other models go to the back of the line, since they tend to be as
 * slow. `prefer` names a backend to ask before the rest, such as the one that answered last time,
 * when it's one that may take the question; otherwise it's left out. Every model asked is tagged
 * with `tag`, for the ledger. `clean` takes secrets out of a reply before `accept` sees it.
 */
export async function askModels<T>(
  engine: Pick<Engine, "route" | "run" | "status">,
  prompt: string,
  options: {
    accept: (text: string) => T | null;
    clean?: (text: string) => string;
    noAnswer: string;
    signal: AbortSignal;
    effort: Effort;
    replySchema?: Schema;
    avoid?: Set<string>;
    live?: () => void;
    timeoutMs?: number;
    tag?: CallTag;
    prefer?: string;
  },
): Promise<Answer<T>> {
  const {
    accept,
    clean = (text) => text,
    noAnswer,
    signal,
    effort: asksAt,
    replySchema,
    avoid = new Set<string>(),
    live = () => {},
    timeoutMs = ASK_TIMEOUT_MS,
    tag,
    prefer,
  } = options;
  const messages: ChatMessage[] = [{ role: "user", content: prompt }];
  const hints = ASK_HINTS;
  const picked = await askable(engine, prompt, avoid, signal);
  if ("why" in picked) return { why: picked.why, blocked: true };
  const others = [...picked.candidates];
  const preferred = others.findIndex((candidate) => candidate.id === prefer);
  if (preferred > 0) others.unshift(...others.splice(preferred, 1));
  const models = backendModels(engine);
  const makerOf = (id: string) => modelMaker(models.get(id)?.model ?? id);
  let asked = 0;
  /** Makers with a model that ran out of time. */
  const slow = new Set<string>();
  while (others.length && asked < MAX_ASKED) {
    live();
    const quicker = others.findIndex((candidate) => !slow.has(makerOf(candidate.id)));
    const [candidate] = others.splice(Math.max(quicker, 0), 1) as [(typeof others)[number]];
    const effort = slow.size ? lowerEffort(asksAt) : asksAt;
    let text = "";
    let finished = false;
    let started = false;
    let refused = false;
    // The model's own limit, beside the dashboard's: either stops it.
    const limit = AbortSignal.timeout(timeoutMs);
    for await (const event of engine.run(
      {
        messages,
        hints: { ...hints, backend: candidate.id, effort },
        alone: true,
        tag,
        ...(replySchema && { replySchema }),
      },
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
    const result = finished ? accept(clean(text)) : null;
    if (result !== null) return { result, label: candidate.label, backend: candidate.id };
    if (!finished && limit.aborted) slow.add(makerOf(candidate.id));
  }
  return { why: noAnswer };
}

export interface AgentRun {
  reply: string;
  error: string | null;
  stopped: boolean;
  /** The backend that ran last, and the effort it ran at, or null when none started. */
  ran: { backend: string; effort: Effort | null } | null;
}

/**
 * Sends one prompt to a held agent-mode session and waits for its reply. After the first turn,
 * each turn carries on where the last left off: the same backend, carrying on its CLI session (see
 * SendInput's carryOn). `started` is told each backend that takes part, as it starts. `hints`
 * steer the run, such as its effort. The turn's calls are tagged with `tag`, for the ledger.
 */
export async function runAgentTurn(
  sessions: Pick<SessionStore, "send" | "follow" | "get">,
  sessionId: string,
  key: string,
  text: string,
  started: (backend: string) => void = () => {},
  hints?: RunHints,
  tag?: CallTag,
): Promise<AgentRun> {
  sessions.send(
    sessionId,
    { text, carryOn: true, ...(hints && { hints }), ...(tag && { tag }) },
    key,
  );
  let ran: AgentRun["ran"] = null;
  for await (const event of sessions.follow(sessionId, 0)) {
    if (event.type !== "attempt") continue;
    ran = { backend: event.backend, effort: event.effort };
    started(event.backend);
  }
  const last = sessions.get(sessionId).messages.at(-1);
  if (last?.role !== "assistant") {
    return { reply: "", error: "The run ended early", stopped: true, ran };
  }
  return {
    reply: last.content,
    error: last.error ?? null,
    stopped: last.stopped === true,
    ran,
  };
}

/** Where a JSON object starts: a brace with a quoted key and a colon after it, or an empty one. */
const OBJECT_START = /\{\s*(?:\}|"[^"\\]*(?:\\.[^"\\]*)*"\s*:)/g;

/** The index just past the brace that closes the one at start, or -1 when none does. */
function closingBrace(text: string, start: number): number {
  let depth = 0;
  let quoted = false;
  for (let at = start; at < text.length; at++) {
    const char = text[at];
    if (quoted) {
      if (char === "\\") at++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return at + 1;
  }
  return -1;
}

/**
 * The JSON objects in a text, in order, without those inside another. Braces around anything else,
 * such as {id}, are passed over. An object that is broken or cut off is null and ends the list, so
 * a piece of it is never taken for the whole and each character is read only a few times.
 */
function* objectsIn(text: string): Generator<Record<string, unknown> | null> {
  const starts = new RegExp(OBJECT_START);
  for (let match = starts.exec(text); match; match = starts.exec(text)) {
    const end = closingBrace(text, match.index);
    let value: Record<string, unknown> | null = null;
    try {
      if (end !== -1) value = JSON.parse(text.slice(match.index, end)) as Record<string, unknown>;
    } catch {
      // Not JSON after all.
    }
    yield value;
    if (!value) return;
    starts.lastIndex = end;
  }
}

/**
 * The first JSON object in a model's reply, such as one in a ```json fence, or null when there is
 * none that parses. Text and braces may stand before and after it.
 *
 * With keys, it is the one object that has any of them, so a stray {} is passed over. When several
 * do, such as an example and then the answer, or a broken object is among them, nothing says which
 * is meant, so it is null and the caller can ask again.
 */
export function jsonIn(text: string, ...keys: string[]): Record<string, unknown> | null {
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n\s*```/i.exec(text)?.[1];
  for (const candidate of [fenced, text]) {
    if (!candidate) continue;
    let found: Record<string, unknown> | null = null;
    for (const value of objectsIn(candidate)) {
      if (value && !keys.length) return value;
      if (value && !keys.some((key) => Object.hasOwn(value, key))) continue;
      if (!value || found) {
        found = null;
        break;
      }
      found = value;
    }
    if (found) return found;
  }
  return null;
}
