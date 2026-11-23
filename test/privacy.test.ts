import assert from "node:assert/strict";
import { test } from "node:test";
import { detectSensitive } from "../src/privacy.ts";

test("flags credentials and identifiers by label only", () => {
  assert.deepEqual(detectSensitive("key: sk-abcdefghijklmnopqrstuvwx"), ["API key"]);
  assert.ok(detectSensitive("-----BEGIN RSA PRIVATE KEY-----").includes("private key"));
  assert.ok(detectSensitive("password = hunter22").includes("password"));
  assert.ok(detectSensitive("ssn 123-45-6789").includes("SSN"));
  assert.ok(detectSensitive("card 4242 4242 4242 4242").includes("card number"));
});

test("leaves ordinary text alone", () => {
  assert.deepEqual(detectSensitive("Explain how a password manager works"), []);
  assert.deepEqual(detectSensitive("Order 1234 5678 9012 3456 shipped"), []);
  assert.deepEqual(detectSensitive("Write a function that adds two numbers"), []);
});
