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
