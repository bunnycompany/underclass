// Smoke tests for src/tools/class.ts.
//   npm run build -w underclass && node packages/under/src/tools/class.test.mjs
//
// These tests exercise the action-dispatch and validation layers only. They
// do NOT launch a real browser. End-to-end tests against Playwright + WebKit
// are intentionally out of scope here — they require `npm i playwright` and
// `npx playwright install webkit` (~150 MB) and a working display-less run,
// none of which we want as a CI dependency.
//
// Imports the built dist (class.ts pulls config.js, which Node cannot resolve
// from the .ts source). `npm run test:unit` builds first.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const distClass = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist", "tools", "class.js");
if (!existsSync(distClass)) {
  console.error("build first: npm run build -w underclass");
  process.exit(2);
}
const { validateClassParams, dispatchClassAction } = await import(distClass);

let failed = 0;
const ok = (name) => console.log(`  \x1b[32m✓\x1b[0m ${name}`);
const fail = (name, got, want) => {
  failed++;
  console.log(`  \x1b[31m✗\x1b[0m ${name}`);
  console.log(`      got:  ${JSON.stringify(got)}`);
  console.log(`      want: ${JSON.stringify(want)}`);
};
const eq = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) ok(name);
  else fail(name, got, want);
};
const truthy = (name, got) => (got ? ok(name) : fail(name, got, "truthy"));
const match = (name, got, re) => (re.test(got) ? ok(name) : fail(name, got, re.toString()));

// --- validation ---------------------------------------------------------
console.log("validation:");

eq("navigate without url is rejected",
  validateClassParams({ action: "navigate" }),
  "action=navigate requires `url`");
eq("navigate with url is accepted",
  validateClassParams({ action: "navigate", url: "https://example.com" }),
  null);
eq("click without selector is rejected",
  validateClassParams({ action: "click" }),
  "action=click requires `selector`");
eq("fill without value is rejected",
  validateClassParams({ action: "click", selector: "input" }),
  null);
eq("fill without selector is rejected",
  validateClassParams({ action: "fill", value: "x" }),
  "action=fill requires `selector` and `value`");
eq("fill without value is rejected",
  validateClassParams({ action: "fill", selector: "input" }),
  "action=fill requires `selector` and `value`");
eq("fill with both is accepted",
  validateClassParams({ action: "fill", selector: "input", value: "x" }),
  null);
eq("fill accepts empty string as a value (legitimate use case)",
  validateClassParams({ action: "fill", selector: "input", value: "" }),
  null);
eq("extract without selector is rejected",
  validateClassParams({ action: "extract" }),
  "action=extract requires `selector`");
eq("screenshot without path is rejected",
  validateClassParams({ action: "screenshot" }),
  "action=screenshot requires `path`");
eq("close with no other args is accepted",
  validateClassParams({ action: "close" }),
  null);
eq("unknown action is rejected",
  validateClassParams({ action: "zoom" }),
  "unknown action: zoom");

// --- dispatch: in-memory fake session ----------------------------------
// We build a tiny ClassSession-shaped fake so dispatchClassAction can be
// exercised without Playwright. The fake records calls in order so the
// navigation-then-click flow can be asserted end-to-end.
function makeFakeSession() {
  const calls = [];
  const page = {
    url: () => "https://example.com/page",
    title: async () => "Example Domain",
    text: async (sel) => {
      calls.push({ kind: "text", sel: sel ?? null });
      return sel === "h1" ? "Example Domain Heading" : "full body text of example.com";
    },
    click: async (sel, opts) => { calls.push({ kind: "click", sel, opts }); },
    fill: async (sel, val, opts) => { calls.push({ kind: "fill", sel, val, opts }); },
    screenshot: async (opts) => { calls.push({ kind: "screenshot", opts }); },
    close: async () => { calls.push({ kind: "page-close" }); },
  };
  const session = {
    current: () => page,
    navigate: async (url, opts) => { calls.push({ kind: "navigate", url, opts }); return page; },
    close: async () => { calls.push({ kind: "session-close" }); },
  };
  return { session, calls, page };
}

console.log("\ndispatch:");

// navigate returns a structured "navigated to X" with title and truncated text
{
  const { session, calls } = makeFakeSession();
  const r = await dispatchClassAction({ action: "navigate", url: "https://example.com" }, session);
  const navigateCalls = calls.filter((c) => c.kind === "navigate");
  eq("navigate records exactly one navigate call", navigateCalls.length, 1);
  eq("navigate first call is navigate", calls[0].kind, "navigate");
  match("navigate result has the navigated-to line", r.content[0].text, /navigated to https:\/\/example\.com\/page/);
  match("navigate result has the title line", r.content[0].text, /title: Example Domain/);
  match("navigate result includes the body text", r.content[0].text, /full body text of example\.com/);
  eq("navigate details has url+title+textLength", r.details, { url: "https://example.com/page", title: "Example Domain", textLength: 29 });
}

// click uses session.current() and records selector+timeout
{
  const { session, calls } = makeFakeSession();
  const r = await dispatchClassAction({ action: "click", selector: "button.agree" }, session);
  eq("click records one call", calls.length, 1);
  eq("click is a click", calls[0].kind, "click");
  eq("click selector matches", calls[0].sel, "button.agree");
  match("click result names the selector", r.content[0].text, /clicked button\.agree/);
}

// fill records selector, value, and uses the default 15s timeout
{
  const { session, calls } = makeFakeSession();
  const r = await dispatchClassAction({ action: "fill", selector: "input[name=token]", value: "hf_secret" }, session);
  eq("fill records one call", calls.length, 1);
  eq("fill is a fill", calls[0].kind, "fill");
  eq("fill selector matches", calls[0].sel, "input[name=token]");
  eq("fill value matches", calls[0].val, "hf_secret");
  eq("fill uses 15000ms default timeout", calls[0].opts.timeout, 15000);
  match("fill result names the selector", r.content[0].text, /filled input\[name=token\]/);
}

// custom timeoutMs is honored
{
  const { session, calls } = makeFakeSession();
  await dispatchClassAction({ action: "fill", selector: "input", value: "x", timeoutMs: 3000 }, session);
  eq("custom timeoutMs is passed through", calls[0].opts.timeout, 3000);
}

// extract returns the locator's text and the (empty) sentinel when blank
{
  const { session } = makeFakeSession();
  const r = await dispatchClassAction({ action: "extract", selector: "h1" }, session);
  eq("extract returns the locator text", r.content[0].text, "Example Domain Heading");
  eq("extract details has the length", r.details.length, "Example Domain Heading".length);
}

// extract on a selector that returns empty uses the (empty) sentinel so the
// model never has to handle a `""` vs `null` distinction.
{
  const session = makeFakeSession().session;
  const orig = session.current().text;
  session.current().text = async () => "";
  const r = await dispatchClassAction({ action: "extract", selector: ".missing" }, session);
  eq("extract on empty returns (empty) sentinel", r.content[0].text, "(empty)");
  session.current().text = orig;
}

// screenshot writes to the requested path
{
  const { session, calls } = makeFakeSession();
  const r = await dispatchClassAction({ action: "screenshot", path: "/tmp/x.png" }, session);
  eq("screenshot records one call", calls.length, 1);
  eq("screenshot is a screenshot", calls[0].kind, "screenshot");
  eq("screenshot path matches", calls[0].opts.path, "/tmp/x.png");
  match("screenshot result names the path", r.content[0].text, /screenshot written to \/tmp\/x\.png/);
}

// close shuts the session down
{
  const { session, calls } = makeFakeSession();
  const r = await dispatchClassAction({ action: "close" }, session);
  eq("close records one call", calls.length, 1);
  eq("close is session-close", calls[0].kind, "session-close");
  match("close result mentions storage state path", r.content[0].text, /storage state saved/);
}

// navigate -> click -> screenshot flow exercises the same current() page
// across three calls, which is the whole point of a session-scoped page handle.
// We look at the kinds we care about and ignore the internal text() reads the
// implementation does (real Playwright needs them to fill the response).
{
  const { session, calls } = makeFakeSession();
  await dispatchClassAction({ action: "navigate", url: "https://huggingface.co/foo" }, session);
  await dispatchClassAction({ action: "click", selector: "button.agree" }, session);
  await dispatchClassAction({ action: "screenshot", path: "/tmp/after.png" }, session);
  const kinds = calls.map((c) => c.kind);
  truthy("navigate flow has a navigate call", kinds.includes("navigate"));
  truthy("navigate flow has a click call", kinds.includes("click"));
  truthy("navigate flow has a screenshot call", kinds.includes("screenshot"));
  eq("navigate flow click selector", calls.find((c) => c.kind === "click").sel, "button.agree");
  eq("navigate flow screenshot path", calls.find((c) => c.kind === "screenshot").opts.path, "/tmp/after.png");
}

// truncation kicks in on very long pages so the context window is bounded.
{
  const session = makeFakeSession().session;
  const orig = session.current().text;
  session.current().text = async () => "x".repeat(20_000);
  const r = await dispatchClassAction({ action: "navigate", url: "https://big.example/" }, session);
  truthy("navigate truncates when text > 8000 chars", r.content[0].text.length < 20_000);
  match("truncation marker is present", r.content[0].text, /…\[truncated,/);
  session.current().text = orig;
}

// small page is not truncated
{
  const session = makeFakeSession().session;
  const r = await dispatchClassAction({ action: "navigate", url: "https://small.example/" }, session);
  truthy("navigate does not truncate short pages", !/…\[truncated,/.test(r.content[0].text));
}

console.log(`\n${failed === 0 ? "\x1b[32m" : "\x1b[31m"}${failed} failure(s)\x1b[0m`);
process.exit(failed === 0 ? 0 : 1);
