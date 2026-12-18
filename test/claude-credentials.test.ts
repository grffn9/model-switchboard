import assert from "node:assert/strict";
import { test } from "node:test";
import { credentialLine } from "../src/claude-credentials.ts";
import type { CredentialInUse } from "../src/claude-credentials.ts";

const key = (env: string) => ({ credential: { type: "api-key", env } as CredentialInUse });
const signIn = (profile: string) => ({
  credential: { type: "sign-in", profile } as CredentialInUse,
});
const none = { credential: null };

test("the startup line says which key the Claude API backends use, once for all of them", () => {
  assert.equal(
    credentialLine([key("ANTHROPIC_API_KEY"), none, key("ANTHROPIC_API_KEY")]),
    "Claude API: using the API key in ANTHROPIC_API_KEY",
  );
});

test("the startup line names the sign-in's profile", () => {
  assert.equal(
    credentialLine([signIn("work")]),
    'Claude API: using the ant sign-in, profile "work"',
  );
});

test("the startup line lists each credential when the backends use different ones", () => {
  assert.equal(
    credentialLine([key("ANTHROPIC_API_KEY"), signIn("default")]),
    'Claude API: using the API key in ANTHROPIC_API_KEY; the ant sign-in, profile "default"',
  );
});

test("there is no startup line when no Claude API backend is set up", () => {
  assert.equal(credentialLine([none]), null);
});
