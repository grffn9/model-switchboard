import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { mock, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Window } from "happy-dom";
import type { AutopilotView } from "../src/autopilot.ts";
import type { Engine } from "../src/engine.ts";
import type { AppsView } from "../src/orchestrator.ts";
import type { Session } from "../src/sessions.ts";
import type { SetupView } from "../src/setup.ts";
import type { RunEvent } from "../src/types.ts";

const PAGE = path.resolve(import.meta.dirname, "../public/index.html");

export type Status = ReturnType<Engine["status"]>;
export type StatusBackend = Status["backends"][number];

/** Answers one request: JSON to send back, or a Response for anything else. */
export type Route = (body: unknown, signal: AbortSignal | undefined) => unknown;

interface SentRequest {
  /** Method and path, without the query, such as "POST /api/sessions". */
  key: string;
  body: unknown;
  headers: Headers;
}

export const IDLE_AUTOPILOT: AutopilotView = {
  enabled: false,
  paused: false,
  checking: false,
  lastPollAt: null,
  error: null,
  repos: [],
  running: 0,
  maxRunning: 1,
  startedToday: 0,
  maxPerDay: 5,
  pausedByDamage: false,
  damage: null,
  builds: [],
};
const NO_APPS: AppsView = { folder: "", apps: [], damage: null };
const SETUP_DONE: SetupView = {
  complete: true,
  instructions: "",
  envFile: ".env",
  shellWins: {},
  providers: [],
  mcpServers: [],
  foundServers: [],
};

/** A run's events, which the test sends one at a time as the server would stream them. */
export class RunStream {
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private readonly body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      this.controller = controller;
    },
  });

  /** The route for GET /api/sessions/:id/events. */
  readonly route: Route = (_body, signal) => {
    signal?.addEventListener("abort", () => this.controller.error(signal.reason));
    return new Response(this.body);
  };

  send(event: RunEvent): void {
    this.controller.enqueue(new TextEncoder().encode(`${JSON.stringify(event)}\n`));
  }

  end(): void {
    this.controller.close();
  }

  /** Breaks the connection, as a server that stops does. */
  fail(): void {
    this.controller.error(new Error("network error"));
  }
}

export interface DashboardOptions {
  status: Status;
  /** What the server has saved. Change a session here to change what the next load returns. */
  sessions?: Session[];
  /** The address's hash: the id of the session to open. */
  hash?: string;
  /** The version of its files the server put in the page. None unless a test gives one. */
  pageVersion?: string;
  /** Extra routes by "METHOD /path", over the ones that only load the page. */
  routes?: Record<string, Route>;
}

export class Dashboard {
  readonly document: Document;
  readonly window: Window;
  /** Every request the page made, oldest first. */
  readonly requests: SentRequest[] = [];
  private readonly unstubbed: string[] = [];
  private readonly options: DashboardOptions;
  /** What the page asked with confirm(), oldest first. */
  readonly asked: string[] = [];
  /** How confirm() is answered: true for OK. Cancel unless a test says otherwise. */
  confirmAnswer = false;

  constructor(window: Window, options: DashboardOptions) {
    this.window = window;
    // Typed as the browser's own document, which is what app.js is written against.
    this.document = window.document as unknown as Document;
    this.options = options;
  }

  /** Stands in for the browser's fetch. A request no route answers fails the test. */
  readonly fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const { pathname } = new URL(url, this.window.location.href);
    const key = `${init.method ?? "GET"} ${pathname}`;
    const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    this.requests.push({ key, body, headers: new Headers(init.headers) });
    const route = this.options.routes?.[key] ?? this.pageRoute(key);
    if (!route) {
      this.unstubbed.push(key);
      return Response.json({ error: `No route for ${key}` }, { status: 404 });
    }
    const reply = await route(body, init.signal ?? undefined);
    return reply instanceof Response ? reply : Response.json(reply);
  };

  /** Stands in for the browser's confirm: notes the question and answers with confirmAnswer. */
  readonly confirm = (message: string): boolean => {
    this.asked.push(message);
    return this.confirmAnswer;
  };

  private pageRoute(key: string): Route | undefined {
    const { status, sessions = [] } = this.options;
    const session = sessions.find(({ id }) => key === `GET /api/sessions/${id}`);
    if (session) return () => session;
    const routes: Record<string, Route> = {
      "GET /api/status": () => status,
      "GET /api/autopilot": () => IDLE_AUTOPILOT,
      "GET /api/apps": () => NO_APPS,
      "GET /api/setup": () => SETUP_DONE,
      "GET /api/sessions": () => ({ sessions }),
    };
    return routes[key];
  }

  /** The bodies posted to a path, oldest first. */
  posted(pathname: string): unknown[] {
    return this.requests.filter(({ key }) => key === `POST ${pathname}`).map(({ body }) => body);
  }

  /**
   * Waits until the page has handled every answer. The stubbed server answers from memory, so
   * the page is done once a turn of the event loop passes without it asking for anything more.
   * Attached files are read on the window's own timers, so it waits for those too.
   */
  async settled(): Promise<void> {
    let seen: number;
    do {
      seen = this.requests.length;
      await this.window.happyDOM.waitUntilComplete();
      await nextTurn();
    } while (this.requests.length !== seen);
    assert.deepEqual(this.unstubbed, [], "every request the page makes has a route");
  }

  /** The one element that matches, so a missing or repeated one fails the test. */
  get<T extends Element = HTMLElement>(selector: string, within: ParentNode = this.document): T {
    const found = this.all<T>(selector, within);
    assert.equal(found.length, 1, `one element matches ${selector}`);
    return found[0] as T;
  }

  /** Every element that matches, in page order. */
  all<T extends Element = HTMLElement>(selector: string, within: ParentNode = this.document): T[] {
    return Array.from(within.querySelectorAll<T>(selector));
  }

  /** Picks an option the way you would, so the page hears about it. */
  pick(select: HTMLSelectElement, value: string): void {
    const option = Array.from(select.options).find((entry) => entry.value === value);
    assert.ok(option && !option.disabled && !select.disabled, `${value} can be picked`);
    select.value = value;
    const change = new this.window.Event("change", { bubbles: true });
    select.dispatchEvent(change as unknown as Event);
  }

  press(target: HTMLElement, key: string, options: { shiftKey?: boolean } = {}): void {
    const event = new this.window.KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
      ...options,
    });
    target.dispatchEvent(event as unknown as Event);
  }
}

/**
 * happy-dom 21 has no popovers, so each one on the page gets the parts app.js uses: showPopover,
 * hidePopover, a :popover-open that matches while it is shown, and the toggle event.
 */
function standInForPopovers(window: Window): void {
  for (const popover of window.document.querySelectorAll("[popover]")) {
    let open = false;
    const matches = popover.matches.bind(popover);
    const toggle = (show: boolean) => {
      open = show;
      const states = show
        ? { oldState: "closed", newState: "open" }
        : { oldState: "open", newState: "closed" };
      popover.dispatchEvent(Object.assign(new window.Event("toggle"), states));
    };
    Object.assign(popover, {
      matches: (selector: string) => (selector === ":popover-open" ? open : matches(selector)),
      showPopover: () => {
        // As in a browser, showing a popover that is already open is a mistake.
        if (open) throw new window.DOMException("The popover is already open", "InvalidStateError");
        toggle(true);
      },
      hidePopover: () => {
        if (open) toggle(false);
      },
    });
  }
}

const TEXT_SHOWN = 60;

/** An element in a few words: its tag, id, classes, and its aria-label or the start of its text. */
function describeElement(element: Element | null): string {
  if (!element) return "null";
  const attributes = ["id", "class", "aria-label"]
    .filter((name) => element.getAttribute(name))
    .map((name) => ` ${name}="${element.getAttribute(name)}"`);
  const tag = `<${element.localName}${attributes.join("")}>`;
  const text = element.getAttribute("aria-label")
    ? ""
    : (element.textContent ?? "").replace(/\s+/g, " ").trim();
  const shown = text.length > TEXT_SHOWN ? `${text.slice(0, TEXT_SHOWN)}…` : text;
  return `${tag}${shown && ` "${shown}"`}${element.isConnected ? "" : " (not on the page)"}`;
}

/**
 * Checks that two elements are the same one. Use this, assertDifferentElement or assertFocused
 * rather than assert.equal, assert.notEqual or assert.deepEqual on elements: when one of those
 * fails, Node prints the elements in full, which walks the whole page until memory runs out.
 */
export function assertSameElement(
  actual: Element | null,
  expected: Element,
  message: string,
): void {
  if (actual === expected) return;
  // Only the message describes the elements. Attached as actual and expected, they'd be printed.
  throw new assert.AssertionError({
    message: [
      message,
      `  expected: ${describeElement(expected)}`,
      `  actual:   ${describeElement(actual)}`,
    ].join("\n"),
    stackStartFn: assertSameElement,
  });
}

/** Checks that two elements aren't the same one, such as a control before and after a redraw. */
export function assertDifferentElement(actual: Element, other: Element, message: string): void {
  if (actual !== other) return;
  throw new assert.AssertionError({
    message: `${message}\n  both are: ${describeElement(actual)}`,
    stackStartFn: assertDifferentElement,
  });
}

/** Checks which element has focus. */
export function assertFocused(page: Dashboard, element: Element, message: string): void {
  assertSameElement(page.document.activeElement, element, message);
}

let opened = 0;

/**
 * Loads public/index.html and runs public/app.js on it, against a stubbed server. The page is
 * closed when the test ends. Only one can be open at a time, since app.js uses the globals a
 * browser gives it.
 */
export async function openDashboard(t: TestContext, options: DashboardOptions): Promise<Dashboard> {
  const hash = options.hash ? `#${options.hash}` : "";
  const window = new Window({ url: `http://localhost/${hash}` });
  const page = new Dashboard(window, options);
  const globals: Record<string, unknown> = {
    window,
    document: window.document,
    location: window.location,
    history: window.history,
    localStorage: window.localStorage,
    fetch: page.fetch,
    confirm: page.confirm,
    // A pair: this FileReader reads only this File, not Node's.
    File: window.File,
    FileReader: window.FileReader,
    // On the window's own timers, which settled() waits for.
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  };
  const before = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  // app.js polls from the moment it loads. Mocked, the polls never fire or keep the test alive.
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  t.after(async () => {
    // Whatever the page is still doing needs the globals, so it finishes before they go.
    await page.settled().finally(async () => {
      mock.timers.reset();
      for (const [name, descriptor] of before) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
      await window.happyDOM.close();
    });
  });
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  window.document.write(readFileSync(PAGE, "utf8"));
  if (options.pageVersion) {
    page.get('meta[name="page-version"]').setAttribute("content", options.pageVersion);
  }
  standInForPopovers(window);
  // app.js sets the page up as it is imported, so each page needs its own copy of the module.
  await import(`../public/app.js?page=${++opened}`);
  await page.settled();
  return page;
}
