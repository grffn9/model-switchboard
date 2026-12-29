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

/**
 * Each provider's names for the plans its usage source reports, by the account's liveSource:
 * OpenAI's plan_type for a Codex sign-in, GitHub's copilot_plan, and the subscriptionType Claude
 * Code stores with its sign-in.
 */
const PLAN_NAMES = {
  codex: {
    free: "Free",
    go: "Go",
    plus: "Plus",
    pro: "Pro",
    team: "Team",
    business: "Business",
    enterprise: "Enterprise",
    edu: "Edu",
  },
  copilot: {
    free: "Free",
    // Sent for Pro, for some students and for an account with no paid plan, so it isn't shown as Pro.
    individual: "Individual",
    individual_edu: "Student",
    individual_pro: "Pro+",
    individual_max: "Max",
    business: "Business",
    enterprise: "Enterprise",
  },
  claude: {
    pro: "Pro",
    max: "Max",
    team: "Team",
    enterprise: "Enterprise",
  },
};

/**
 * Names an account with the plan its provider reports, such as "ChatGPT (Codex) · Pro plan" or
 * "GitHub Copilot · Pro+ plan". A plan this app doesn't know is shown as the provider wrote it;
 * with no plan read, the account's own label stands alone, so it never names a plan the account
 * may not be on.
 */
export function accountName(account) {
  if (!account.plan) return account.label;
  const names = Object.hasOwn(PLAN_NAMES, account.liveSource ?? "")
    ? PLAN_NAMES[account.liveSource]
    : {};
  const plan = Object.hasOwn(names, account.plan) ? names[account.plan] : account.plan;
  return `${account.label} · ${plan} plan`;
}

const calls = (count) => `${count} call${count === 1 ? "" : "s"}`;

/**
 * Says how many calls a budget's amount leaves out or counts only in part, since they were cut
 * off before the provider reported their full cost. Null when the amount is complete.
 */
export function costGapNote(gaps) {
  if (!gaps) return null;
  const parts = [];
  if (gaps.unknown) {
    parts.push(
      `${calls(gaps.unknown)} with unknown cost, cut off before the provider reported it.`,
    );
  }
  if (gaps.partial) {
    parts.push(
      `${calls(gaps.partial)} counted in part, cut off before the provider reported the rest.`,
    );
  }
  if (!parts.length) return null;
  return `${parts.join(" ")} You may have spent more than shown.`;
}

/**
 * Names what a Claude API backend bills: the variable its key is in, or its sign-in's profile.
 * Null for a backend that reports neither.
 * @param {{ type: "api-key", env: string } | { type: "sign-in", profile: string } | null} credential
 */
export function credentialNote(credential) {
  if (!credential) return null;
  return credential.type === "api-key"
    ? `API key: ${credential.env}`
    : `ant sign-in: ${credential.profile}`;
}

/** True when the account can take prompts: it has quota left, or routing may spend its credits. */
const hasUsageLeft = (account) => account.headroom > 0 || account.credits === "spending";

/** What routing does with a credit balance, to show beside it. */
export function creditBalanceLabel(account) {
  if (account.credits === "off") return "Credit balance, not used for routing";
  if (account.credits === "spending" && !account.cooldownUntil) {
    return "Credit balance, in use: the plan is used up";
  }
  return account.headroom <= 0 && account.liveError
    ? "Credit balance, not used until it can be read again"
    : "Credit balance, used once the plan runs out";
}

/**
 * Says which limits have no numbers because they reset after the last read, or null when none did.
 * @param {{ resetLimits?: object[] }} account
 * @param {(limit: any) => string} nameLimit
 */
export function resetNote(account, nameLimit) {
  if (!account.resetLimits?.length) return null;
  const names = account.resetLimits.map(nameLimit).join(", ");
  return `Reset since the last read, so no numbers until the next one: ${names}.`;
}

/** Says that prompts sent to the account spend credits, or null when none can right now. */
export function creditNote(account) {
  if (account.credits !== "spending" || account.cooldownUntil) return null;
  return "No plan usage left: prompts sent here spend credits.";
}

/**
 * Says why an account with no recent reading is stopped, or null when that isn't why.
 * @param {{ stop?: string | null, planBackAt?: number | null }} account
 * @param {(ms: number) => string} [formatTime] How long until a time, such as "3 h".
 */
export function stopNote(account, formatTime = String) {
  if (account.stop === "unread") {
    return "Not used until its usage is read: if the plan is used up, prompts would spend credits. To allow that, set spendCredits: true in the config.";
  }
  if (account.stop === "stale") {
    // An hour is READING_TRUST_MS in src/credits.ts.
    return "Not used until its usage is read again: the last reading is over an hour old, so the plan may be used up by now and prompts would spend credits. To allow that, set spendCredits: true in the config.";
  }
  if (account.stop !== "used-up") return null;
  const until = account.planBackAt
    ? `that resets in ${formatTime(account.planBackAt)} or a read shows usage left`
    : "its usage can be read again";
  return `Its plan was used up when last read, so it's not used until ${until}.`;
}

/** True when only a missing or too old reading stops the account, not usage known to be gone. */
const needsReading = (account) => account.stop === "unread" || account.stop === "stale";

/** True when the account has a backend set up here. */
export function isSetUp(account, backends) {
  return backends.some((backend) => backend.account === account.id && backend.available);
}

/**
 * Splits accounts for the usage panel. Shown: set up with usage left, or paused by you, so its
 * Resume button stays in view, or stopped only until its usage is read. Used up: set up but
 * out of usage or blocked by the provider. Accounts with nothing set up are in neither.
 */
export function usageGroups(accounts, backends) {
  const shown = [];
  const usedUp = [];
  for (const account of accounts) {
    if (!isSetUp(account, backends)) continue;
    const paused = account.cooldownReason === "Paused by you";
    const gives = account.cooldownUntil ? paused : hasUsageLeft(account) || needsReading(account);
    (gives ? shown : usedUp).push(account);
  }
  return { shown, usedUp };
}

/**
 * True when a model is set up and stopped by a pause of its own, which can be cleared by itself.
 * While its whole account is paused, the account's Resume is the one that helps.
 */
export function isModelPaused(backend, account) {
  return Boolean(backend.available && backend.pausedUntil && !account.cooldownUntil);
}

/** True when any of the account's models is paused on its own. */
export function hasPausedModel(account, backends) {
  return backends.some(
    (backend) => backend.account === account.id && isModelPaused(backend, account),
  );
}

/**
 * When the first model pause ends, for an account kept from working by its models' own pauses:
 * at least one is paused and no set-up model is ready. Null when one is ready, or when the
 * account's own pause or used-up usage is what stops it, since a model's pause ending won't help.
 */
export function modelsPausedUntil(account, backends) {
  if (!hasUsageLeft(account) || !hasPausedModel(account, backends)) return null;
  const own = backends.filter((backend) => backend.account === account.id);
  if (own.some((backend) => backend.ready)) return null;
  const paused = own.filter((backend) => isModelPaused(backend, account));
  return Math.min(...paused.map((backend) => backend.pausedUntil));
}

/** An account's status light and label in the usage panel. */
export function accountStatus(account, backends) {
  if (account.cooldownUntil) {
    return ["critical", account.cooldownReason === "Paused by you" ? "Paused" : "Blocked"];
  }
  if (!isSetUp(account, backends)) return ["off", "Not set up"];
  if (account.stop === "unread") return ["critical", "Usage not read"];
  if (account.stop === "stale") return ["critical", "Usage too old"];
  if (!hasUsageLeft(account)) return ["critical", "Limit reached"];
  if (modelsPausedUntil(account, backends)) return ["critical", "Models paused"];
  if (account.credits === "spending") return ["warning", "Spending credits"];
  if (account.headroom < 0.2) return ["warning", "Running low"];
  return ["good", "Available"];
}

/**
 * Keeps the backend groups with a backend that is ready, paused on its own, or missing from its
 * local server, so its Resume or Check again button stays in view.
 * @template {{ account: object, backends: { ready: boolean, localModelMissing?: boolean }[] }} T
 * @param {T[]} groups
 * @returns {T[]}
 */
export function readyGroups(groups) {
  return groups.filter((group) =>
    group.backends.some(
      (backend) =>
        backend.ready || backend.localModelMissing || isModelPaused(backend, group.account),
    ),
  );
}
