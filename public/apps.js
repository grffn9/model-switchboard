/** The wording of the Apps panel and the epic page, kept free of the DOM so Node can test it. */

import { STATE_LABELS, stateTone } from "./autopilot.js";

/** @type {Record<string, string>} */
export const STEP_LABELS = {
  draft: "Draft",
  create: "Making repo",
  scaffold: "Setting up",
  check: "Checking",
  plan: "Planning",
  build: "Building",
  done: "Done",
};

/** What a new charter's box suggests writing: the parts the orchestrator plans from. */
export const CHARTER_HINT = [
  "What the app is, who it's for, and what they can do with it.",
  "",
  "## Non-goals",
  "What it must not do or include.",
  "",
  "## Constraints",
  "Stack, platforms, data, privacy, anything fixed.",
  "",
  "## Done when",
  "What a user can do once it's finished, one point each.",
].join("\n");

/** The same for a charter of new work in a repo you already have. */
export const EXISTING_HINT = [
  "What to add or change in the app, and who it's for.",
  "",
  "## Non-goals",
  "What it must not do or touch.",
  "",
  "## Constraints",
  "What has to stay as it is, and anything else fixed.",
  "",
  "## Done when",
  "What a user can do once it's finished, one point each.",
].join("\n");

/**
 * What starting an app does, for a draft's page.
 * @param {boolean} existing whether it's built in a repo you already have
 * @returns {string}
 */
export function startNote(existing) {
  const rest = `then builds it goal by goal through autopilot, within autopilot's caps, merging each goal${existing ? " into that branch" : ""} once it is met. It asks you only what the charter can't settle.`;
  return existing
    ? `Starting makes a branch named autopilot-develop from the repo's main branch and adds your charter to it, has an agent set it up with acceptance tests, ${rest} Your main branch and your own checkout aren't touched: once the charter is met, it opens a pull request into main for you to merge.`
    : `Starting makes a GitHub repo beside this one with your gh sign-in, has an agent set it up with acceptance tests from your charter, ${rest}`;
}

/**
 * @typedef {object} AppQuestion
 * @property {string} id
 * @property {string} text
 * @property {"charter" | "retry" | "goals"} kind
 * @property {boolean} blocking
 * @property {boolean} answered
 * @property {number | null} [issue] the goal it's about, which is all that waits for the answer
 * @property {QuestionAdvice | null} [advice] the question laid out as options, once a model has;
 *   null when no model could
 */

/**
 * @typedef {object} QuestionAdvice
 * @property {string} decision what you're deciding, in a line
 * @property {{ label: string, detail: string }[]} options
 * @property {number} recommended the index of the option a model recommends
 * @property {string} why
 * @property {string} by the model that laid it out
 */

/**
 * @typedef {object} App
 * @property {string} id
 * @property {string} step
 * @property {boolean} paused
 * @property {boolean} [existing]
 * @property {boolean} [writing] whether a model is writing a draft's charter
 * @property {string | null} [note] what the app is doing or waiting on, in a line
 * @property {boolean} [charterWaiting] whether an edit of the charter waits to go into the repo
 * @property {string | null} [repo]
 * @property {string | null} [finalPr] the pull request for you to merge a finished app with
 * @property {{ issue: number, state: string }[]} goals
 * @property {AppQuestion[]} questions
 * @property {{ issue: number }[]} [repairs] goals whose builds said a locked test is wrong,
 *   waiting for an agent to check the tests
 * @property {GoalQueue | null} [queue] the goals planned ahead, not filed yet
 */

/**
 * @typedef {object} GoalQueue
 * @property {{ key: string, title: string, needs: string[] }[]} goals in the order they start
 * @property {string | null} [stale] why it's planned again before more of it starts
 */

/**
 * The questions still waiting on you, the ones the app can't go on without first.
 * @param {App} app
 * @returns {AppQuestion[]}
 */
export function openQuestions(app) {
  const open = app.questions.filter((question) => !question.answered);
  return [...open.filter((question) => question.blocking), ...open.filter((q) => !q.blocking)];
}

/**
 * Whether the app itself can't go on until you answer, whatever its goals are at.
 * @param {App} app
 */
function heldUp(app) {
  return app.questions.some(
    (question) => question.blocking && !question.answered && (question.issue ?? null) === null,
  );
}

/**
 * Whether the app has stopped until you answer: the app itself, or every goal it's building. A
 * question about one goal doesn't stop the others.
 * @param {App} app
 */
export function waitsForYou(app) {
  if (heldUp(app)) return true;
  const asked = app.questions.filter((question) => question.blocking && !question.answered);
  const stuck = new Set(asked.map((question) => question.issue));
  const building = app.goals.filter((goal) => goal.state === "building");
  return app.step === "build" && stuck.size > 0 && building.every((goal) => stuck.has(goal.issue));
}

/**
 * The app's status word.
 * @param {App} app
 * @returns {string}
 */
export function appStatus(app) {
  if (app.step === "draft") return app.writing ? "Writing charter" : STEP_LABELS.draft;
  if (app.step === "done") return STEP_LABELS.done;
  if (app.paused) return "Paused";
  if (waitsForYou(app)) return "Needs you";
  if (app.existing && app.step === "create") return "Adding charter";
  return STEP_LABELS[app.step] ?? app.step;
}

/**
 * The app's status light: pulsing while it works, filled once done, a warning while it waits for
 * you, and a hollow ring while paused or not started.
 * @param {App} app
 * @returns {"running" | "good" | "warning" | "off"}
 */
export function appTone(app) {
  if (app.step === "done") return "good";
  if (app.step === "draft") return app.writing ? "running" : "off";
  if (app.paused) return "off";
  if (waitsForYou(app)) return "warning";
  return "running";
}

/**
 * How far the app's goals have got, as real counts.
 * @param {App} app
 * @returns {string}
 */
export function goalsText(app) {
  if (!app.goals.length) return "No goals filed yet.";
  const merged = app.goals.filter((goal) => goal.state === "merged").length;
  return `${merged} of ${app.goals.length} goal${app.goals.length === 1 ? "" : "s"} merged.`;
}

/**
 * Joins names as "a", "a and b", or "a, b and c".
 * @param {string[]} names
 */
function listOf(names) {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * The goals the app has planned ahead, in the order they start, each with what it needs merged
 * first: a filed goal by its issue, one still queued by its title. A need the queue no longer
 * holds is left out, as the orchestrator does. Titles are planner output: show them as text.
 * @param {App} app
 * @returns {{ title: string, needs: string }[]}
 */
export function queuedGoals(app) {
  const goals = app.queue?.goals ?? [];
  const titles = new Map(goals.map((goal) => [goal.key, goal.title]));
  return goals.map((goal) => {
    const names = goal.needs.flatMap((need) =>
      need.startsWith("#") ? [need] : titles.has(need) ? [titles.get(need) ?? ""] : [],
    );
    const needs = names.length
      ? `After ${listOf(names)} merge${names.length === 1 ? "s" : ""}.`
      : "Needs nothing merged first.";
    return { title: goal.title, needs };
  });
}

/**
 * Why the queued goals will be planned again before any more of them start, or nothing.
 * @param {App} app
 * @returns {string}
 */
export function queueStale(app) {
  const why = app.queue?.goals.length ? app.queue.stale : null;
  return why ? `Planned again before any of it starts, since ${why.replaceAll("`", "")}.` : "";
}

/**
 * The button that answers a question: free text for the charter, one press for the others.
 * @param {AppQuestion["kind"]} kind
 * @returns {{ label: string, text: boolean }}
 */
export function answerControl(kind) {
  if (kind === "retry") return { label: "Try again", text: false };
  if (kind === "goals") return { label: "Allow more", text: false };
  return { label: "Answer", text: true };
}

/**
 * Where a question's options are: a model still laying them out, ready, or none because no model
 * could. Null for a question one press answers, which needs none.
 * @param {AppQuestion} question
 * @returns {"waiting" | "ready" | "none" | null}
 */
export function adviceState(question) {
  if (question.kind !== "charter") return null;
  if (question.advice === undefined) return "waiting";
  return question.advice ? "ready" : "none";
}

/**
 * Text as a note shows it, for comparing: no backticks, and spaces run together.
 * @param {string} text
 */
const flat = (text) => text.replaceAll("`", "").replace(/\s+/g, " ").trim();

/**
 * Whether the app's note only repeats what an open question below it shows, so it can be left
 * out. The orchestrator writes "Waiting for you: " and the question's whole text, then what you're
 * deciding once options are laid out, as the question itself does. A note that says anything else
 * isn't a repeat. Drafts show no questions.
 * @param {App} app
 * @returns {boolean}
 */
export function noteRepeatsDecision(app) {
  if (!app.note || app.step === "draft") return false;
  const said = flat(app.note.replace(/^\s*Waiting for you:/, ""));
  return openQuestions(app).some(
    (question) => flat(question.advice?.decision ?? question.text) === said,
  );
}

/**
 * The answer that goes into the charter: the option you picked and what it means, then anything
 * you added. With "own", or an option that isn't there, it's only what you wrote.
 * @param {QuestionAdvice} advice
 * @param {number | "own"} choice
 * @param {string} note
 * @returns {string}
 */
export function adviceAnswer(advice, choice, note) {
  const added = note.replace(/\s+/g, " ").trim();
  const option = choice === "own" ? undefined : advice.options[choice];
  if (!option) return added;
  const picked = option.detail ? `${option.label}: ${option.detail}` : option.label;
  return added ? `${picked} ${added}` : picked;
}

/**
 * What the panel would draw, so it redraws only when this changes and leaves what you type alone.
 * @param {{ apps: App[], damage?: import("./autopilot.js").StateDamage | null }} view
 * @returns {string}
 */
export function renderKey(view) {
  return JSON.stringify(view);
}

/** The stages an app goes through, and the step each one starts at. */
const STAGES = ["Charter", "Repo", "Setup", "Goals", "Done"];
const STAGE_STEPS = [["draft"], ["create"], ["scaffold"], ["check", "plan", "build"]];

/**
 * How far an app has got, as stages that are done, current or still to come.
 * @param {App} app
 * @returns {{ label: string, state: "done" | "current" | "next" }[]}
 */
export function stages(app) {
  const finished = app.step === "done";
  const at = STAGE_STEPS.findIndex((steps) => steps.includes(app.step));
  return STAGES.map((label, index) => ({
    label,
    state: finished || index < at ? "done" : index === at ? "current" : "next",
  }));
}

/**
 * The autopilot build of a goal, if there has been one.
 * @template {{ id: string }} T
 * @param {App} app
 * @param {{ issue: number }} goal
 * @param {T[]} builds
 * @returns {T | undefined}
 */
export function buildOf(app, goal, builds) {
  return builds.find((build) => build.id === `${app.repo}#${goal.issue}`);
}

/**
 * The session and pull request a goal links to: its build's, or the ones kept with the goal once
 * autopilot's list has dropped that build.
 * @param {{ sessionId?: string | null, prUrl?: string | null }} goal
 * @param {{ sessionId?: string | null, prUrl?: string | null }} [build]
 * @returns {{ sessionId: string | null, prUrl: string | null }}
 */
export function goalLinks(goal, build) {
  const { sessionId = null, prUrl = null } = build ?? goal;
  return { sessionId, prUrl };
}

/**
 * Builds the orchestrator goes on with by itself, so they don't wait for you as others do. A goal
 * handed back to be refined is the exception until you answer about it.
 */
const HANDED_BACK = new Set(["needs-you", "refine-goal", "skipped"]);

/**
 * Whether a question the goal can't go on without waits on you, such as whether to build it again
 * after you stopped its build or it failed too often.
 * @param {{ questions: { blocking: boolean, answered: boolean, issue?: number | null }[] }} app
 * @param {{ issue: number }} goal
 * @returns {boolean}
 */
export function goalAsked(app, goal) {
  return app.questions.some(
    (question) => question.blocking && !question.answered && question.issue === goal.issue,
  );
}

/**
 * A goal's status word and light: its build's while there is one.
 * @param {{ state: string, handback?: string | null, answered?: boolean }} goal
 * @param {{ state: string }} [build]
 * @param {boolean} [testsChecked] whether it waits for an agent to check a locked test its build
 *   said is wrong, which needs nothing from you
 * @param {boolean} [asked] whether a question about it waits on you, from `goalAsked`
 * @returns {{ tone: string, text: string }}
 */
export function goalStatus(goal, build, testsChecked = false, asked = false) {
  if (goal.state === "merged") return { tone: "good", text: "Merged" };
  if (goal.state === "closed") return { tone: "off", text: "Closed" };
  if (testsChecked) return { tone: "running", text: "Checking tests" };
  // Handed back to be refined, it waits for your answer whether or not its build is still listed.
  if (goal.handback && !goal.answered) return { tone: "warning", text: "Needs you" };
  if (asked) return { tone: "warning", text: "Needs you" };
  if (!build) return { tone: "off", text: "Waiting" };
  if (HANDED_BACK.has(build.state)) return { tone: "off", text: "Came back" };
  return { tone: stateTone(build.state), text: STATE_LABELS[build.state] ?? build.state };
}

/**
 * A repo in the menu of where to build, with the app that has to be finished with first.
 * @param {{ name: string, usedBy?: string | null }} repo
 * @returns {string}
 */
export function repoLabel(repo) {
  return repo.usedBy ? `${repo.name} (${repo.usedBy} is built here)` : repo.name;
}

/**
 * When your edit of the charter goes into the repo, or nothing when no edit waits.
 * @param {App} app
 * @returns {string}
 */
export function waitingEdit(app) {
  if (!app.charterWaiting) return "";
  if (app.paused) return "Your edit goes into the repo once you resume the app.";
  if (heldUp(app)) return "Your edit goes into the repo once you answer what the app waits for.";
  return "Your edit goes into the repo before the app's next step.";
}
