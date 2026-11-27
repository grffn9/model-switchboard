/**
 * Names the model a provider limit belongs to, or null for a limit on the whole account. It uses
 * the account's own backend for that model, without the account part of its label, and falls
 * back to the provider's name for the model, such as its id or a family like "Fable".
 */
export function limitModelName(limit, backends, accountId) {
  if (!limit.model) return null;
  const wanted = limit.model.toLowerCase();
  const backend = backends.find(
    (entry) => entry.account === accountId && entry.model.toLowerCase() === wanted,
  );
  return backend ? backend.label.split(" · ").at(-1) : limit.model;
}

/** True when the account has a backend set up here. */
export function isSetUp(account, backends) {
  return backends.some((backend) => backend.account === account.id && backend.available);
}

/**
 * Splits accounts for the usage panel. Shown: set up with usage left, or paused by you, so its
 * Resume button stays in view. Used up: set up but out of usage or blocked by the provider.
 * Accounts with nothing set up are in neither.
 */
export function usageGroups(accounts, backends) {
  const shown = [];
  const usedUp = [];
  for (const account of accounts) {
    if (!isSetUp(account, backends)) continue;
    const paused = account.cooldownReason === "Paused by you";
    const gives = account.cooldownUntil ? paused : account.headroom > 0;
    (gives ? shown : usedUp).push(account);
  }
  return { shown, usedUp };
}

/**
 * Keeps the backend groups that have at least one backend ready.
 * @template {{ backends: { ready: boolean }[] }} T
 * @param {T[]} groups
 * @returns {T[]}
 */
export function readyGroups(groups) {
  return groups.filter((group) => group.backends.some((backend) => backend.ready));
}
