import {
  EFFORT_SLOT,
  isLocalBackend,
  ModelListError,
  ModelLists,
  parseOpenAiModels,
} from "model-backends";
import type { Account, Backend, ListedModel, ModelList, ModelLister } from "model-backends";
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

/** Ollama's default tag, which a model named without a tag gets: llama3.2 is llama3.2:latest. */
const LATEST = /:latest$/;

/**
 * The ids a model goes by: its own, and one per effort level when it has an {effort} slot, so
 * a backend fixed at "gpt-oss-120b-medium" matches a listed "gpt-oss-120b-{effort}". An id
 * ending in Ollama's ":latest" tag also goes by the name without it. A listed model's id is its
 * model; a backend's is its own name, so its model is used instead.
 */
function requestIds(entry: RoutedBackend | ListedModel): string[] {
  const name = "model" in entry ? entry.model : entry.id;
  const untagged = LATEST.test(name) ? [name.replace(LATEST, "")] : [];
  if (!name.includes(EFFORT_SLOT)) return [name, ...untagged];
  return [name, ...untagged, ...entry.efforts.map((level) => name.replaceAll(EFFORT_SLOT, level))];
}

/** A snapshot date ending an id, as in claude-haiku-4-5-20251001. */
const SNAPSHOT = /-20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/;

/**
 * Gives a dated id and its undated name one id to compare by, going by a provider's list. An
 * undated name is an alias of the newest date listed for it, so claude-haiku-4-5 is
 * claude-haiku-4-5-20251001. Two dates are two models and never match each other. A dated id
 * is taken for its undated name only when the list has that name and no dates for it.
 */
function snapshotResolver(models: ListedModel[]): (id: string) => string {
  const listed = idsOf(models);
  const newest = new Map<string, string>();
  for (const id of listed) {
    if (!SNAPSHOT.test(id)) continue;
    const name = id.replace(SNAPSHOT, "");
    // Only the dates differ, so the later one also sorts last.
    if (id > (newest.get(name) ?? "")) newest.set(name, id);
  }
  return (id) => {
    if (!SNAPSHOT.test(id)) return newest.get(id) ?? id;
    const name = id.replace(SNAPSHOT, "");
    return listed.has(name) && !newest.has(name) ? name : id;
  };
}

const sameId = (id: string) => id;

/** Every id these entries go by, each passed through `resolve`. */
const idsOf = (entries: (RoutedBackend | ListedModel)[], resolve = sameId) =>
  new Set(entries.flatMap(requestIds).map(resolve));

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
 * free-tier key. A dated id and its undated name count as one model: see `snapshotResolver`.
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
    const resolve = snapshotResolver(models);
    const listed = idsOf(models, resolve);

    for (const backend of listing) {
      if (!requestIds(backend).some((id) => listed.has(resolve(id)))) {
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
      resolve,
    );
    const configured = idsOf(own, resolve);
    // What this account has gained, so a list with both of a model's names adds it once.
    const gained = new Set<string>();
    const prefix = labelPrefix(own, account);
    for (const model of models) {
      const runs = requestIds(model).map(resolve);
      if (!model.chat || runs.some((id) => configured.has(id) || elsewhere.has(id))) continue;
      const name = model.id.replace(`-${EFFORT_SLOT}`, "").replace(EFFORT_SLOT, "");
      const id = `${account.id}/${name.replace(LATEST, "")}`;
      if (ids.has(id) || gained.has(resolve(model.id))) continue;
      ids.add(id);
      gained.add(resolve(model.id));
      const price = account.kind === "api" ? priceOf(model.id) : null;
      added.push({
        ...template,
        id,
        label: `${prefix} · ${model.label}`,
        model: model.id,
        efforts: model.efforts,
        price: price ?? { input: 0, output: 0 },
        // The template's own, which say nothing about this model.
        cachedInputPrice: undefined,
        cacheWritePrice: undefined,
        longContextPrice: undefined,
        benchmarkModel: undefined,
        skills: {},
        fromProvider: true,
      });
    }
  }
  return { backends: [...backends, ...added], unlisted };
}

/** How often a server on this computer is asked for its models, as often as whether it runs. */
const LOCAL_LIST_TTL_MS = 15_000;
/** A server on this computer answers at once or not at all, so a decision never waits long. */
const LOCAL_LIST_TIMEOUT_MS = 5_000;

/**
 * Lists what a model server on this computer, such as Ollama or LM Studio, has at its
 * OpenAI-compatible /models. It needs no key, so a key is sent only when the backend has one.
 * Ollama's ":latest" tag is left out of the names shown.
 */
export function localModelLister(
  deps: { fetch?: typeof fetch; env?: Record<string, string | undefined> } = {},
): ModelLister {
  const fetchFn = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const env = deps.env ?? process.env;
  return async (backend, signal) => {
    if (!backend.baseUrl) throw new ModelListError("No baseUrl to list models from");
    const url = `${backend.baseUrl.replace(/\/+$/, "")}/models`;
    const host = new URL(url).host;
    const key = (
      backend.apiKey ?? (backend.apiKeyEnv ? env[backend.apiKeyEnv] : undefined)
    )?.trim();
    const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
    let response: Response;
    try {
      response = await fetchFn(url, { headers, signal, redirect: "manual" });
    } catch {
      throw new ModelListError(`Could not reach ${host}`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new ModelListError(`${host} returned HTTP ${response.status} for its model list`);
    }
    const body: unknown = await response.json().catch(() => {
      throw new ModelListError(`${host} sent a model list that isn't JSON`);
    });
    return parseOpenAiModels(body).map((model) => ({
      ...model,
      label: model.label.replace(LATEST, ""),
    }));
  };
}

/** What the engine reads of the providers' model lists. */
export type ModelListSource = Pick<ModelLists, "canList" | "refresh" | "get">;

/**
 * Each account's model list, from its provider hourly, and from a server on this computer every
 * 15 seconds, so a model you pull or remove there shows up or goes without a restart.
 */
export class ProviderModelLists implements ModelListSource {
  private readonly remote: ModelLists;
  private readonly local: ModelLists;
  /** Accounts listed through a server on this computer. */
  private readonly localAccounts = new Set<string>();

  constructor(remote: ModelLists, local?: ModelLists) {
    this.remote = remote;
    this.local =
      local ??
      new ModelLists(
        { openai: localModelLister() },
        { ttlMs: LOCAL_LIST_TTL_MS, timeoutMs: LOCAL_LIST_TIMEOUT_MS },
      );
  }

  canList(backend: Backend): boolean {
    return isLocalBackend(backend) ? this.local.canList(backend) : this.remote.canList(backend);
  }

  async refresh(backends: Backend[], force = false): Promise<void> {
    const local = backends.filter(isLocalBackend);
    for (const backend of local) this.localAccounts.add(backend.account);
    await Promise.all([
      this.remote.refresh(
        backends.filter((backend) => !isLocalBackend(backend)),
        force,
      ),
      this.local.refresh(local, force),
    ]);
  }

  get(accountId: string): ModelList {
    return this.localAccounts.has(accountId)
      ? this.local.get(accountId)
      : this.remote.get(accountId);
  }
}
