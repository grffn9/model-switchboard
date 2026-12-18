import { EFFORT_SLOT, isLocalBackend } from "model-backends";
import type { Account, ListedModel } from "model-backends";
import { missingLocalModel } from "./local-models.ts";
import type { Price } from "./pricing.ts";
import type { RoutedBackend } from "./types.ts";

/** The backends routing sees once each provider's own model list is applied to the config's. */
export interface ListedBackends {
  /** The config's backends, then the models providers list that the config doesn't have. */
  backends: RoutedBackend[];
  /** Config backends whose provider has stopped listing their model, with why. */
  unlisted: Map<string, string>;
}

/**
 * The ids a model goes by: its own, and one per effort level when it has an {effort} slot, so
 * a backend fixed at "gpt-oss-120b-medium" matches a listed "gpt-oss-120b-{effort}". A listed
 * model's id is its model; a backend's is its own name, so its model is used instead.
 */
function requestIds(entry: RoutedBackend | ListedModel): string[] {
  const name = "model" in entry ? entry.model : entry.id;
  if (!name.includes(EFFORT_SLOT)) return [name];
  return [name, ...entry.efforts.map((level) => name.replaceAll(EFFORT_SLOT, level))];
}

const idsOf = (entries: (RoutedBackend | ListedModel)[]) => new Set(entries.flatMap(requestIds));

/** Where two backends reach the same provider: the same adapter at the same address. */
const providerOf = (backend: RoutedBackend) => `${backend.adapter} ${backend.baseUrl ?? ""}`;

/** "Antigravity" from labels such as "Antigravity · Gemini 4 Hydrogen". */
function labelPrefix(backends: RoutedBackend[], account: Account): string {
  for (const backend of backends) {
    const at = backend.label.indexOf(" · ");
    if (at > 0) return backend.label.slice(0, at);
  }
  return account.label;
}

/**
 * Applies each account's model list, read from its provider, to the config's backends.
 *
 * A config backend whose model the provider no longer lists can't be used, so it goes in
 * `unlisted`. A chat model the provider lists that no config backend runs is added, through
 * the account's first listing backend, with no skill scores: you can pick it, but routing never
 * sends it a prompt until the config scores it. A model the config already runs on another
 * account of the same provider is left there, such as a paid-tier Gemini model listed to a
 * free-tier key.
 *
 * `listFor` gives an account's list, or null when there is none to go by. `canList` says
 * whether a backend's adapter lists its models. `priceOf` gives a model's list price, for a
 * metered account's budget, or null when nothing prices it.
 */
export function applyModelLists(
  backends: RoutedBackend[],
  accounts: Map<string, Account>,
  listFor: (accountId: string) => ListedModel[] | null,
  canList: (backend: RoutedBackend) => boolean,
  priceOf: (model: string) => Price | null = () => null,
): ListedBackends {
  const unlisted = new Map<string, string>();
  const added: RoutedBackend[] = [];
  const ids = new Set(backends.map((backend) => backend.id));

  for (const account of accounts.values()) {
    const models = listFor(account.id);
    if (!models) continue;
    const own = backends.filter((backend) => backend.account === account.id);
    const listing = own.filter(canList);
    const template = listing[0];
    if (!template) continue;
    const listed = idsOf(models);

    for (const backend of listing) {
      if (!requestIds(backend).some((id) => listed.has(id))) {
        unlisted.set(
          backend.id,
          // A server on this computer lists only the models pulled to it.
          isLocalBackend(backend)
            ? missingLocalModel(backend)
            : `${labelPrefix(own, account)} no longer lists this model for you`,
        );
      }
    }

    const provider = providerOf(template);
    const elsewhere = idsOf(
      backends.filter(
        (backend) => backend.account !== account.id && providerOf(backend) === provider,
      ),
    );
    const configured = idsOf(own);
    const prefix = labelPrefix(own, account);
    for (const model of models) {
      const runs = requestIds(model);
      if (!model.chat || runs.some((id) => configured.has(id) || elsewhere.has(id))) continue;
      const id = `${account.id}/${model.id.replace(`-${EFFORT_SLOT}`, "").replace(EFFORT_SLOT, "")}`;
      if (ids.has(id)) continue;
      ids.add(id);
      const price = account.kind === "api" ? priceOf(model.id) : null;
      added.push({
        ...template,
        id,
        label: `${prefix} · ${model.label}`,
        model: model.id,
        efforts: model.efforts,
        price: price ?? { input: 0, output: 0 },
        skills: {},
        fromProvider: true,
      });
    }
  }
  return { backends: [...backends, ...added], unlisted };
}
