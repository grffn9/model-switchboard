/**
 * The Routing decision panel's override: rerun the latest prompt on a model and effort you pick
 * when you disagree with the router. No DOM, so tests can import it.
 */

/** The same words as SessionStore.rerun() in src/sessions.ts. */
const ATTACHMENTS_NOTE =
  "This prompt had attachments the server no longer keeps. Send it again with them to use another model.";

/**
 * @typedef {object} RerunOption
 * @property {string} id
 * @property {string} label
 * @property {string[]} efforts Levels the model accepts, lowest first. Empty: no effort setting.
 */

/**
 * @typedef {object} RerunGroup
 * @property {string} label The account's name.
 * @property {RerunOption[]} options
 */

/**
 * @typedef {object} RoutedDecision
 * @property {string} backend
 * @property {string | null} effort
 * @property {{ id: string, label: string, account: string }[]} candidates
 * @property {{ id: string, offTask?: boolean }[]} [excluded]
 */

/**
 * Whether to show the override, and why it can't be used if so. It needs a routed prompt that
 * isn't running, in a session autopilot doesn't hold. The server keeps attachments only in memory,
 * so it says whether it still has them: `attachmentsKept`.
 * @param {{ status: string, messages: { role: string, content: string, attachments?: string[] }[],
 *   decision: RoutedDecision | null, held?: string, attachmentsKept?: boolean } | null} session
 * @returns {{ show: boolean, reason: string | null }}
 */
export function rerunState(session) {
  const prompt = session?.messages.findLast((message) => message.role === "user");
  if (!session || !prompt || !session.decision || session.status === "running") {
    return { show: false, reason: null };
  }
  if (session.held) return { show: true, reason: session.held };
  const gone = prompt.attachments?.length && !session.attachmentsKept;
  return { show: true, reason: gone ? ATTACHMENTS_NOTE : null };
}

/**
 * The models a prompt can be rerun on: the ones the router found able to take it, and those only
 * its guess at the task left out, grouped by account in config order. Until the backend list
 * loads, the decision's own candidates are used.
 * @param {RoutedDecision} decision
 * @param {{ id: string, label: string, account: string, efforts: string[] }[]} backends
 * @param {{ id: string, label: string }[]} accounts
 * @returns {RerunGroup[]}
 */
export function rerunGroups(decision, backends, accounts) {
  const offTask = (decision.excluded ?? []).filter((entry) => entry.offTask);
  const eligible = new Set([...decision.candidates, ...offTask].map((entry) => entry.id));
  const known = backends.filter((backend) => eligible.has(backend.id));
  const models = known.length
    ? known
    : decision.candidates.map((candidate) => ({ ...candidate, efforts: [] }));
  const owners = accounts.length
    ? accounts
    : [...new Set(models.map((model) => model.account))].map((id) => ({ id, label: id }));
  return owners
    .map((account) => ({
      label: account.label,
      options: models
        .filter((model) => model.account === account.id)
        .map(({ id, label, efforts }) => ({ id, label, efforts })),
    }))
    .filter((group) => group.options.length);
}

/**
 * Where the form starts: the router's own pick and effort, so you change only what you disagree
 * with. A pick no longer on offer falls back to the first model, and an effort the model doesn't
 * accept to Auto.
 * @param {RoutedDecision} decision
 * @param {RerunGroup[]} groups
 * @returns {{ backend: string, effort: string }}
 */
export function rerunDefaults(decision, groups) {
  const options = groups.flatMap((group) => group.options);
  const pick = options.find((option) => option.id === decision.backend);
  const effort =
    pick && decision.effort && pick.efforts.includes(decision.effort) ? decision.effort : "auto";
  return { backend: (pick ?? options[0])?.id ?? "", effort };
}
