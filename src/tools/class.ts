/**
 * `class` — drive a real browser from the agent loop, so it can stop handing
 * off to the user on auth walls, gated-repo approvals, and OAuth device flows.
 *
 * Why a Playwright + WebKit backend and not felinks / lynx / curl: the
 * handoffs in this repo's history (130+ across the Aug 18–27 sessions) are
 * almost entirely interactive — gated HF repos, OAuth device codes, passkey
 * prompts, web-app JS that only runs in a real engine. Static text fetch
 * solves none of them. The cost is one `npm i playwright && npx playwright
 * install webkit` (~150 MB on disk, ~1–2 s per `navigate`); the benefit is
 * the model can finish the job instead of asking the human to drive the
 * browser.
 *
 * State: one browser, one context, one current page. The page persists across
 * calls in the same session so the model can `navigate` → `screenshot` to see
 * what loaded → `click` the "Agree" button → `navigate` again. Cookies and
 * localStorage persist across runs at ~/.underclass/class-storage.json, so a
 * single successful login authenticates every later `navigate` to the same
 * origin. This is the whole point of the tool: the auth wall is the thing
 * `under` kept getting stuck on, and the fix is to remember state.
 *
 * What this tool cannot do, on purpose: WebAuthn / passkey challenges
 * (Playwright's virtual authenticator is a separate API we don't expose here;
 * the model should hand those off to the user), CAPTCHAs (no general bypass
 * exists, and we shouldn't pretend), and persistent cross-session credentials
 * for sites that explicitly forbid it. The tool description says so, so the
 * model knows to hand off rather than loop.
 *
 * Optional dependency. The tool is registered regardless of whether
 * `playwright` is installed; on first use, if it's not, the action returns
 * a clear error pointing at the install command. This keeps the first PR a
 * zero-risk addition for users who don't have Playwright.
 */
import { mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { underDir } from "../config.js";

const STORAGE_PATH = join(underDir(), "class-storage.json");
const DEFAULT_TIMEOUT_MS = 15_000;

// A deliberately narrow interface over a Playwright page. The point of having
// it is twofold: the test can inject a fake, and a future swap to a different
// engine (Chromium / Firefox) only has to satisfy this surface.
interface ClassPage {
  url(): string;
  title(): Promise<string>;
  text(selector?: string): Promise<string>;
  click(selector: string, opts: { timeout: number }): Promise<void>;
  fill(selector: string, value: string, opts: { timeout: number }): Promise<void>;
  screenshot(opts: { path: string }): Promise<void>;
  close(): Promise<void>;
}

interface ClassSession {
  current(): ClassPage;
  navigate(url: string, opts: { timeout: number }): Promise<ClassPage>;
  close(): Promise<void>;
}

async function makeBackend(): Promise<{ newSession: () => Promise<ClassSession> }> {
  // Dynamic import: if playwright isn't installed, the tool stays registered
  // and surfaces a clear error on first use rather than crashing the whole
  // agent load. The action call is the right place to discover missing deps.
  let pw: any; // typed as any because playwright is an optional dep
  try {
    // @ts-ignore — optional dep; tsc may not have the types until installed
    pw = await import("playwright");
  } catch {
    throw new Error(
      "class requires the optional `playwright` dependency. " +
        "Install with: npm i playwright && npx playwright install webkit",
    );
  }
  return {
    // WebKit: smallest of the three engines (~150 MB on disk vs 300+ for
    // Chromium) and the only one of the three that consistently runs truly
    // headless on macOS without a display-server dance. The storageState API
    // is uniform across engines, so swapping to chromium is a one-line change
    // if a workload ever needs it.
    newSession: async () => {
      // WebKit is the default (smallest, reliably headless on macOS 27).
      // UNDER_CLASS_ENGINE=chromium|firefox|webkit overrides — one test host's
      // Playwright WebKit (macOS 26.7) hangs on inspector-pipe handshake;
      // Chromium launches. The storageState API is the same on all three.
      const engineName = (process.env.UNDER_CLASS_ENGINE ?? "webkit").toLowerCase();
      const engine = pw[engineName] ?? pw.webkit;
      const browser = await engine.launch({ headless: true });
      const storage = existsSync(STORAGE_PATH) ? STORAGE_PATH : undefined;
      const ctx = await browser.newContext(storage ? { storageState: storage } : {});

      let pageWrap: ClassPage | null = null;
      const wrap = (page: any): ClassPage => ({
        url: () => page.url(),
        title: () => page.title(),
        async text(selector) {
          if (selector) {
            const el = page.locator(selector).first();
            return (await el.textContent({ timeout: DEFAULT_TIMEOUT_MS })) ?? "";
          }
          return (await page.locator("body").innerText({ timeout: DEFAULT_TIMEOUT_MS })) ?? "";
        },
        async click(selector, opts) {
          await page.locator(selector).first().click({ timeout: opts.timeout });
        },
        async fill(selector, value, opts) {
          await page.locator(selector).first().fill(value, { timeout: opts.timeout });
        },
        async screenshot(opts) {
          mkdirSync(dirname(opts.path), { recursive: true });
          await page.screenshot({ path: opts.path });
        },
        async close() {
          await page.close();
        },
      });

      const persist = async () => {
        try {
          mkdirSync(dirname(STORAGE_PATH), { recursive: true });
          await ctx.storageState({ path: STORAGE_PATH });
        } catch {
          /* best effort — never block close on a write failure */
        }
      };

      const session: ClassSession = {
        current() {
          if (!pageWrap) throw new Error("no current page — call `navigate` first");
          return pageWrap;
        },
        async navigate(url, opts) {
          if (pageWrap) await pageWrap.close().catch(() => undefined);
          const page = await ctx.newPage();
          await page.goto(url, { timeout: opts.timeout, waitUntil: "domcontentloaded" });
          pageWrap = wrap(page);
          return pageWrap;
        },
        async close() {
          if (pageWrap) await pageWrap.close().catch(() => undefined);
          await persist();
          await ctx.close();
          await browser.close();
        },
      };
      return session;
    },
  };
}

// One session per agent run, lazily opened on first action. The cache is
// process-local; the storage state file is what survives across runs.
let cached: ClassSession | null = null;
async function getSession(): Promise<ClassSession> {
  if (cached) return cached;
  const backend = await makeBackend();
  cached = await backend.newSession();
  return cached;
}

function err(message: string) {
  return {
    content: [{ type: "text" as const, text: `class: ${message}` }],
    details: { error: message },
  };
}

// truncate the body text we hand back to the model so an enormous page doesn't
// blow up the context window. 8k chars ≈ 2k tokens; enough for a model to make
// a decision about which selector to click next.
const MAX_TEXT_CHARS = 8_000;

// Pure per-action dispatcher, exported for tests. Takes a session (real or
// fake) so the action paths can be exercised without Playwright installed.
// Returns the same shape as the tool's execute handler.
export async function dispatchClassAction(
  params: {
    action: "navigate" | "click" | "fill" | "extract" | "screenshot" | "close";
    url?: string;
    selector?: string;
    value?: string;
    path?: string;
    timeoutMs?: number;
  },
  session: ClassSession,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }> {
  const timeout = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (params.action === "navigate") {
    const page = await session.navigate(params.url!, { timeout });
    const text = await page.text();
    const title = await page.title();
    const truncated = text.length > MAX_TEXT_CHARS
      ? text.slice(0, MAX_TEXT_CHARS) + `\n…[truncated, ${text.length - MAX_TEXT_CHARS} more chars]`
      : text;
    return {
      content: [{ type: "text" as const, text: `navigated to ${page.url()}\ntitle: ${title}\n\n${truncated}` }],
      details: { url: page.url(), title, textLength: text.length },
    };
  }
  if (params.action === "click") {
    const page = session.current();
    await page.click(params.selector!, { timeout });
    return { content: [{ type: "text" as const, text: `clicked ${params.selector} on ${page.url()}` }], details: { url: page.url() } };
  }
  if (params.action === "fill") {
    const page = session.current();
    await page.fill(params.selector!, params.value!, { timeout });
    return { content: [{ type: "text" as const, text: `filled ${params.selector} on ${page.url()}` }], details: { url: page.url() } };
  }
  if (params.action === "extract") {
    const page = session.current();
    const text = await page.text(params.selector!);
    return { content: [{ type: "text" as const, text: text || "(empty)" }], details: { url: page.url(), length: text.length } };
  }
  if (params.action === "screenshot") {
    const page = session.current();
    await page.screenshot({ path: params.path! });
    return { content: [{ type: "text" as const, text: `screenshot written to ${params.path}` }], details: { path: params.path } };
  }
  if (params.action === "close") {
    await session.close();
    return { content: [{ type: "text" as const, text: "browser closed; storage state saved to " + STORAGE_PATH }], details: {} };
  }
  return err(`unknown action: ${(params as { action: string }).action}`);
}

// Pure validation, exported for tests. Returns null on success, or an error
// message string when a required parameter is missing for the chosen action.
export function validateClassParams(params: {
  action: string;
  url?: string;
  selector?: string;
  value?: string;
  path?: string;
}): string | null {
  switch (params.action) {
    case "navigate":   return params.url ? null : "action=navigate requires `url`";
    case "click":      return params.selector ? null : "action=click requires `selector`";
    case "fill":       return (params.selector && params.value !== undefined) ? null : "action=fill requires `selector` and `value`";
    case "extract":    return params.selector ? null : "action=extract requires `selector`";
    case "screenshot": return params.path ? null : "action=screenshot requires `path`";
    case "close":      return null;
    default:           return `unknown action: ${params.action}`;
  }
}

export const classTool = defineTool({
  name: "class",
  label: "Browse the web",
  description:
    "Drive a real headless WebKit browser. Use this whenever a step in the task " +
    "requires a browser to finish — gated-repo approval pages, OAuth device flows, " +
    "logins, clicking 'Agree and access repository', filling a token field, or any " +
    "page whose behaviour only shows up after its JavaScript runs. NOT for fetching " +
    "raw bytes of a URL (use `bash` + `curl` for that) and NOT for static docs " +
    "(use `read` on the file). The browser keeps cookies and localStorage across " +
    "calls in this session and across runs at ~/.underclass/class-storage.json, so a " +
    "single successful `fill` of a login form authenticates every later `navigate` " +
    "to the same origin. " +
    "CANNOT DO: WebAuthn / passkey challenges (hand those off to the user — the " +
    "model cannot satisfy them), CAPTCHAs (hand off), and any site that explicitly " +
    "forbids automated browsers in its terms. " +
    "Actions: navigate(url) opens a URL and stashes it as the current page; " +
    "click(selector) clicks the first element matching selector on the current page; " +
    "fill(selector, value) types into the first matching input; extract(selector) " +
    "returns the text of the first matching element; screenshot(path) writes a PNG of " +
    "the current page to `path` (read the file with the `read` tool afterwards to " +
    "see it — note: a multimodal model is required to actually look at it); " +
    "close() shuts the browser down and persists the storage state.",
  promptSnippet: "class: drive a real browser (navigate / click / fill / screenshot) so the agent can finish auth-walled tasks instead of handing them off",
  parameters: Type.Object({
    action: Type.Enum(["navigate", "click", "fill", "extract", "screenshot", "close"], {
      description: "What to do. navigate opens a URL and makes it the current page; click/fill/extract operate on the current page's first matching selector; screenshot writes a PNG of the current page to `path`; close shuts the browser down.",
    }),
    url: Type.Optional(Type.String({ description: "URL to navigate to. Required for action=navigate; ignored otherwise. http(s) only." })),
    selector: Type.Optional(Type.String({ description: "CSS selector. Required for click/fill/extract. Prefer a specific selector (e.g. 'button.agree', 'input[name=token]') — broad selectors match the first occurrence and may not be the one you meant." })),
    value: Type.Optional(Type.String({ description: "String to type into the selected field. Required for action=fill." })),
    path: Type.Optional(Type.String({ description: "File path to write the screenshot PNG. Required for action=screenshot. Parent directories are created." })),
    timeoutMs: Type.Optional(Type.Number({ description: "Per-action timeout in milliseconds (default 15000). The navigate timeout covers page load; click/fill/extract time out waiting for the selector to appear." })),
  }),
  execute: async (_id, params) => {
    // Validate per-action requirements up front. A missing-required error is
    // always cheaper than launching a browser to discover the call is malformed.
    const validationError = validateClassParams(params);
    if (validationError) throw new Error(`class: ${validationError}`);

    try {
      const session = await getSession();
      const result = await dispatchClassAction(params, session);
      if ("error" in (result.details ?? {})) throw new Error(String((result.details as { error: string }).error));
      if (params.action === "close") cached = null;
      return result;
    } catch (e) {
      // Pi marks tool failures through thrown errors, not an error-shaped
      // details object (or an extra isError field on a returned result).
      throw new Error(`class: ${e instanceof Error ? e.message : String(e)}`);
    }
  },
});
