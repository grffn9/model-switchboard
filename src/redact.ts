/** What an error shows in place of a key. */
const PLACEHOLDER = "[key]";
/** Anything shorter is a stand-in for a server that needs no key, such as "ollama", and is a word. */
const SHORTEST_KEY = 8;

/**
 * The text with [key] in place of an API key, also where the key is written as in a URL or in
 * JSON. Providers do quote keys: Google names a suspended one in full. Call it before anything
 * shortens or parses the text, since a key cut in half no longer matches. model-backends does the
 * same for its own adapters, but doesn't export it.
 */
export function redactKey(text: string, key: string | undefined): string {
  const value = key?.trim().toWellFormed();
  if (!value || value.length < SHORTEST_KEY) return text;
  return [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)].reduce(
    (clean, form) => clean.replaceAll(form, PLACEHOLDER),
    text,
  );
}
