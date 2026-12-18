import { claudeCredential } from "model-backends";
import type { RoutedBackend } from "./types.ts";

/**
 * Which credential a Claude API backend runs on, safe to show: the variable its API key is in or
 * the `ant auth login` profile it is signed in with, never the key or token itself.
 */
export type CredentialInUse =
  { type: "api-key"; env: string } | { type: "sign-in"; profile: string };

/** The credential a Claude API backend uses, or null for one without any or another provider's. */
export function credentialInUse(
  backend: RoutedBackend,
  env: Record<string, string | undefined>,
): CredentialInUse | null {
  if (backend.adapter !== "anthropic") return null;
  const credential = claudeCredential(backend, env);
  if (credential.type === "sign-in") return { type: "sign-in", profile: credential.profile };
  // Backends here come from the config, so a key was read from the variable named there.
  if (credential.type === "api-key" && backend.apiKeyEnv) {
    return { type: "api-key", env: backend.apiKeyEnv };
  }
  return null;
}

/** What startup logs about the Claude API backends' credentials, or null when none is set up. */
export function credentialLine(backends: { credential: CredentialInUse | null }[]): string | null {
  const names = backends.flatMap(({ credential }) => {
    if (!credential) return [];
    return credential.type === "api-key"
      ? `the API key in ${credential.env}`
      : `the ant sign-in, profile "${credential.profile}"`;
  });
  return names.length ? `Claude API: using ${[...new Set(names)].join("; ")}` : null;
}
