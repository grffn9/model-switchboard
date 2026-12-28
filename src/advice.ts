/**
 * A question for you laid out as a choice: what you're deciding, two to four answers, and the one a
 * model recommends, with why. Used for an app's charter questions and for the goals autopilot
 * hands back to you, so both read the same way.
 */
import { jsonIn, objectSchema } from "./agents.ts";
import type { Schema } from "./agents.ts";

export const NO_HARM =
  "Never plan anything that needs money spent, an account or API key created, anything deployed or published, or a legal decision: ask the author instead.";

/**
 * A question laid out as a choice: what you're deciding, the answers that fit the charter or goal,
 * and the one a model recommends, with why. Model output only, shown beside what it came from.
 */
export interface QuestionAdvice {
  /** What you're deciding, in a line. */
  decision: string;
  /**
   * Two to four answers, each a short label and what choosing it means. "ready" marks one for a
   * hand-back that only labels the issue ready again, which the Autopilot panel can do for you.
   */
  options: { label: string; detail: string; action?: "ready" }[];
  /** The index of the option the model recommends. */
  recommended: number;
  /** Why, from the charter or the goal. */
  why: string;
  /** The model that gave it. */
  by: string;
}

/** A question an app's agents stopped on, which only the charter's author can settle. */
export interface CharterQuestion {
  name: string;
  charter: string;
  question: string;
  /** The goal the question is about, and why its build came back, if it did. */
  goal?: { issue: number; title: string; handback?: string | null };
}

/** An issue autopilot handed back to you, and what you need to know to decide what's next. */
export interface Handback {
  /** `owner/name`. */
  repo: string;
  issue: number;
  title: string;
  /** The issue's Goal section as it is now, or null when it has none. */
  goal: string | null;
  state: "refine-goal" | "needs-you";
  /** What autopilot said when it handed the issue back. */
  note: string;
  /** More on why, such as a reviewer's findings or a failed check's output, if there is any. */
  details: string | null;
  /** The branch the next build carries on from, or null when it starts over. */
  branch: string | null;
}

const ADVICE_LIMITS = { decision: 200, label: 80, detail: 400, why: 500, options: 4 };
const MAX_DETAILS = 3_000;

/** Text squeezed onto one line and cut to a length, or "" when there is none. */
function oneLine(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** The reply asked for, the same whatever the question came from. */
function replyFormat(input: {
  reader: string;
  example: string;
  detail: string;
  basis: string;
  settles: string;
  /** When an option's "action" is "ready", for a question whose options have one. */
  ready?: string;
}): string[] {
  const action = input.ready ? ', "action": "none"' : "";
  return [
    "Reply with only a JSON object:",
    `{"decision": "...", "options": [{"label": "...", "detail": "..."${action}}], "recommended": 0, "why": "..."}`,
    `- "decision": what the ${input.reader} is deciding, in one plain line under 120 characters, such as "${input.example}".`,
    `- "options": 2 to 4 distinct answers the ${input.reader} could give, most likely first. "label" is a few words; "detail" ${input.detail}`,
    ...(input.ready ? [`- "action": "ready" only when ${input.ready}; otherwise "none".`] : []),
    `- "recommended": the index in "options" of the answer that best fits ${input.basis}.`,
    `- "why": one or two sentences on why, pointing to what in ${input.settles} settles it, or saying that ${input.settles === "the charter" ? "the charter doesn't" : "nothing there does"} and it is the simplest choice to change later.`,
    NO_HARM,
  ];
}

function charterPrompt(input: CharterQuestion): string {
  const { goal } = input;
  return [
    `Help the author of ${input.name} answer a question. AI agents are building the app from its charter, and they have stopped on a question only the author can settle. The author will read your reply in a small panel, so lay the question out as a clear choice and recommend one answer.`,
    "",
    "The charter, in the author's words, with the decisions they've made since:",
    "",
    input.charter.trim() || "(The charter is empty.)",
    "",
    `The question: ${input.question.trim()}`,
    ...(goal
      ? [
          "",
          `It is about the goal #${goal.issue} ${goal.title}.`,
          ...(goal.handback ? [`Why its build came back: ${goal.handback.trim()}`] : []),
        ]
      : []),
    "",
    ...replyFormat({
      reader: "author",
      example: "Which currency trip costs are shown in",
      detail:
        "says in one or two sentences what choosing it means for the app. Each must be a complete answer an agent could act on without asking again.",
      basis: "the charter and its goal",
      settles: "the charter",
    }),
  ].join("\n");
}

const READY = "autopilot: ready";

function handbackPrompt(input: Handback): string {
  const note = input.note.trim();
  const details = input.details?.trim() ?? "";
  const extra = details && details !== note ? details : "";
  const clipped = extra.length > MAX_DETAILS ? `${extra.slice(0, MAX_DETAILS - 1)}…` : extra;
  const label = `autopilot: ${input.state}`;
  const why =
    input.state === "refine-goal"
      ? "It came back for the owner to refine the goal, since a build couldn't meet it as written."
      : "It stopped and came back for the owner to look at.";
  return [
    `Help the owner of ${input.repo} decide what to do with issue #${input.issue} ${input.title}. Autopilot, an AI agent, builds issues labelled \`${READY}\` toward the Goal section in the issue, until a model that didn't build it confirms every point of it. It handed this one back with the \`${label}\` label. ${why} The owner will read your reply in a small panel, so lay the decision out as a clear choice and recommend one answer.`,
    "",
    "The issue's goal:",
    "",
    input.goal?.trim() || "(The issue has no Goal section.)",
    "",
    `What autopilot said: ${note}`,
    ...(clipped ? ["", "More on why:", "", clipped] : []),
    "",
    input.branch
      ? `Its work so far is on the branch ${input.branch}. Labelling the issue \`${READY}\` again starts a new build that carries on from it.`
      : `Labelling the issue \`${READY}\` again starts a new build, which starts over from the base branch.`,
    "",
    ...replyFormat({
      reader: "owner",
      example: "Whether to narrow the goal to the toggle alone",
      detail: `says in one or two sentences what the owner does on GitHub to pick it and what follows, such as: label the issue \`${READY}\` again as it is to give the build another try; edit the Goal section in a way you state, then label it ready; split part of it into a new issue; or close the issue. Each must be complete enough to act on without asking again.`,
      basis: "the goal and why the build came back",
      settles: "the goal or why the build came back",
      ready: `all the owner does to pick that option is add the \`${READY}\` label, with the issue and its goal left exactly as they are`,
    }),
  ].join("\n");
}

/** What a model is asked to turn a question for you into a choice with a recommendation. */
export function advicePrompt(input: CharterQuestion | { handback: Handback }): string {
  return "handback" in input ? handbackPrompt(input.handback) : charterPrompt(input);
}

/** The reply `advicePrompt` asks for, as `parseAdvice` reads it, with options of one shape. */
function adviceSchema(option: Record<string, Schema>): Schema {
  return objectSchema({
    decision: { type: "string" },
    options: { type: "array", items: objectSchema(option) },
    recommended: { type: "integer" },
    why: { type: "string" },
  });
}

const OPTION = { label: { type: "string" }, detail: { type: "string" } };

/** The reply to a charter question. */
export const CHARTER_ADVICE_SCHEMA = adviceSchema(OPTION);

/** The reply to a hand-back, whose options also say whether they only need the ready label. */
export const HANDBACK_ADVICE_SCHEMA = adviceSchema({
  ...OPTION,
  action: { type: "string", enum: ["ready", "none"] },
});

/** The choice a model laid out, or null when the reply isn't one: fewer than two options, say. */
export function parseAdvice(text: string): Omit<QuestionAdvice, "by"> | null {
  const data = jsonIn(text, "options");
  if (!data) return null;
  const decision = oneLine(data.decision, ADVICE_LIMITS.decision);
  const why = oneLine(data.why, ADVICE_LIMITS.why);
  const listed: unknown[] = Array.isArray(data.options) ? data.options : [];
  const given = listed.map((entry) => {
    const { label, detail, action } = (entry ?? {}) as Record<string, unknown>;
    return {
      label: oneLine(label, ADVICE_LIMITS.label),
      detail: oneLine(detail, ADVICE_LIMITS.detail),
      // Anything else a model gives is no action, so that option is only described.
      ...(action === "ready" && { action: "ready" as const }),
    };
  });
  const options = given.filter((option) => option.label).slice(0, ADVICE_LIMITS.options);
  if (!decision || !why || options.length < 2) return null;
  if (typeof data.recommended !== "number") return null;
  // The model counts the blank options that were dropped, so find its choice among those kept.
  const chosen = given[data.recommended];
  const recommended = chosen ? options.indexOf(chosen) : -1;
  if (recommended < 0) return null;
  return { decision, options, recommended, why };
}
