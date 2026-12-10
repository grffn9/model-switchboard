/** The Apps panel's wording, kept free of the DOM so it can be tested in Node. */

/** @type {Record<string, string>} */
export const STEP_LABELS = {
  create: "Making repo",
  scaffold: "Setting up",
  check: "Checking",
  plan: "Planning",
  build: "Building",
  answer: "Rewriting goal",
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
 * What starting an app does, for the New app form.
 * @param {boolean} existing whether it's built in a repo you already have
 * @returns {string}
 */
export function startNote(existing) {
  const rest =
    "then builds it goal by goal through autopilot, within autopilot's caps, merging each goal once it is met. It asks you only what the charter can't settle.";
  return existing
    ? `It adds your charter to the repo's main branch, has an agent set the repo up with acceptance tests from it, ${rest} Nothing waits for your review, and your own checkout isn't touched.`
    : `It makes a GitHub repo beside this one with your gh sign-in, has an agent set it up with acceptance tests from your charter, ${rest}`;
}

/**
 * @typedef {object} AppQuestion
 * @property {string} id
 * @property {string} text
 * @property {"charter" | "retry" | "goals"} kind
 * @property {boolean} blocking
 * @property {boolean} answered
 */

/**
 * @typedef {object} App
 * @property {string} id
 * @property {string} step
 * @property {boolean} paused
 * @property {boolean} [existing]
 * @property {{ issue: number, state: string }[]} goals
 * @property {AppQuestion[]} questions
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
 * Whether the app has stopped until you answer.
 * @param {App} app
 */
export function waitsForYou(app) {
  return app.questions.some((question) => question.blocking && !question.answered);
}

/**
 * The app's status word.
 * @param {App} app
 * @returns {string}
 */
export function appStatus(app) {
  if (app.step === "done") return STEP_LABELS.done;
  if (app.paused) return "Paused";
  if (waitsForYou(app)) return "Needs you";
  if (app.existing && app.step === "create") return "Adding charter";
  return STEP_LABELS[app.step] ?? app.step;
}

/**
 * The app's status light: pulsing while it works, filled once done, a warning while it waits for
 * you, and a hollow ring while paused.
 * @param {App} app
 * @returns {"running" | "good" | "warning" | "off"}
 */
export function appTone(app) {
  if (app.step === "done") return "good";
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
 * What the panel would draw, so it redraws only when this changes and leaves what you type alone.
 * @param {{ apps: App[] }} view
 * @param {string[]} sessionIds
 * @returns {string}
 */
export function renderKey(view, sessionIds) {
  return JSON.stringify([view, sessionIds]);
}
