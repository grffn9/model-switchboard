import type { IncomingMessage, Server } from "node:http";
import { openBrowser } from "./open-browser.ts";
import { isAllowedRequest } from "./server.ts";

/**
 * Sent by the dashboard page with every API call, and by nothing else, so a page can be told
 * from a health check, a deploy or curl. public/app.js spells it out again.
 */
export const PAGE_HEADER = "x-switchboard-page";

/** How long a tab from an earlier run gets. An open page asks again 1 second after a failure. */
const WAIT_MS = 2_000;

export interface ReuseTabOptions {
  open?: (url: string) => void;
  log?: (message: string) => void;
}

/**
 * Opens the dashboard, unless a tab left open from an earlier run asks this server for something
 * within the wait. Call it once the server listens.
 */
export function openUnlessTabReturns(
  server: Server,
  url: string,
  { open = openBrowser, log = console.log }: ReuseTabOptions = {},
): void {
  const settle = () => {
    clearTimeout(timer);
    server.off("request", look);
    server.off("close", settle);
  };
  const look = ({ headers }: IncomingMessage) => {
    if (!headers[PAGE_HEADER] || !isAllowedRequest(headers.host, headers.origin)) return;
    settle();
    log("The dashboard is already open in a browser tab, so no new one was opened.");
  };
  const timer = setTimeout(() => {
    settle();
    open(url);
  }, WAIT_MS);
  server.on("request", look);
  server.on("close", settle);
}
