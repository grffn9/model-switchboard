import { defaultAdapters } from "model-backends";
import type { Adapter } from "model-backends";
import { decisionsAdapter } from "./decisions.ts";

/** Adapters model-switchboard registers on top of the package's built-in ones. */
export const APP_ADAPTERS = ["decisions"];

/** The package's adapters plus the Decisions API adapter, which only makes routing decisions. */
export function appAdapters(): Record<string, Adapter> {
  return defaultAdapters({ decisions: decisionsAdapter });
}
