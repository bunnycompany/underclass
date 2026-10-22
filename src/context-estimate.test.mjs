/**
 * context-estimate.ts: the categorized context-window breakdown extracted
 * from what used to be a single-number estimateFirstRequestTokens().
 *
 * The important test here is the pinning one: it compares the refactored
 * estimateFirstRequestTokens() against an INDEPENDENTLY-TRANSCRIBED copy of
 * the pre-refactor formula (not a call back into the same code), the same
 * pattern config.test.mjs uses to pin generationBudget() against pi's own
 * clamp. A refactor that "obviously preserves behavior" is exactly the kind
 * of claim this repo's own measurement-correctness history says to verify,
 * not assume — see root CLAUDE.md, "How this repo gets measurement wrong".
 *
 * Run: node packages/under/src/context-estimate.test.mjs   (needs a build)
 */
import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist");
if (!existsSync(join(dist, "context-estimate.js"))) {
  console.error("build first: npm run build");
  process.exit(2);
}
const { categorizeContext, estimateFirstRequestTokens, BUILTIN_TOOL_NAMES } = await import(join(dist, "context-estimate.js"));

let pass = 0;
let fail = 0;
const t = (name, fn) => {
  try {
    fn();
    pass++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    fail++;
    console.log(`  FAIL ${name}\n       ${e.message.split("\n")[0]}`);
  }
};

/**
 * Transcribed verbatim from packages/under/src/index.ts before this
 * refactor (git history has the original if this ever needs re-checking).
 * Deliberately NOT imported from anywhere — the whole point is an
 * independent copy to pin against, not a self-referential check.
 */
function estimateFirstRequestTokensLegacyMath(session, userPrompt) {
  let chars = (session.systemPrompt ?? "").length + userPrompt.length;
  try {
    for (const name of session.getActiveToolNames?.() ?? []) {
      const d = session.getToolDefinition?.(name);
      if (d) chars += JSON.stringify({ name: d.name, description: d.description, parameters: d.parameters }).length;
    }
  } catch {
    /* estimating is best effort */
  }
  return Math.ceil(chars / 4);
}

function fakeSession(overrides = {}) {
  const tools = overrides.tools ?? {
    read: { name: "read", description: "Read a file", parameters: { type: "object" } },
    fetch_url: { name: "fetch_url", description: "Fetch a URL over MCP", parameters: { type: "object" } },
  };
  return {
    systemPrompt: overrides.systemPrompt ?? "You are a helpful coding agent.",
    getActiveToolNames: () => Object.keys(tools),
    getToolDefinition: (n) => tools[n],
    messages: overrides.messages ?? [],
  };
}

t("pin: estimateFirstRequestTokens matches the pre-refactor formula exactly, several fixtures", () => {
  const cases = [
    { session: fakeSession(), prompt: "fix the off-by-one bug in stats.js" },
    { session: fakeSession({ systemPrompt: "" }), prompt: "" },
    { session: fakeSession({ tools: {} }), prompt: "short" },
    {
      session: fakeSession({
        systemPrompt: "x".repeat(3000),
        tools: {
          a: { name: "a", description: "d".repeat(500), parameters: { type: "object", properties: { x: { type: "string" } } } },
          b: { name: "b", description: "e".repeat(500), parameters: {} },
        },
      }),
      prompt: "y".repeat(1200),
    },
  ];
  for (const c of cases) {
    const got = estimateFirstRequestTokens(c.session, c.prompt);
    const want = estimateFirstRequestTokensLegacyMath(c.session, c.prompt);
    assert.equal(got, want, `mismatch for prompt length ${c.prompt.length}`);
  }
});

t("estimateFirstRequestTokens ignores a getToolDefinition that throws (best-effort, same as before)", () => {
  const session = fakeSession();
  session.getToolDefinition = () => {
    throw new Error("boom");
  };
  // Must not throw, and must fall back to systemPrompt+prompt chars only.
  const got = estimateFirstRequestTokens(session, "hello");
  const want = Math.ceil((session.systemPrompt.length + "hello".length) / 4);
  assert.equal(got, want);
});

t("categorizeContext: tool schemas split into systemTools vs mcpTools by BUILTIN_TOOL_NAMES membership", () => {
  const session = fakeSession({
    tools: {
      read: { name: "read", description: "builtin", parameters: {} },
      fetch_url: { name: "fetch_url", description: "not builtin", parameters: {} },
    },
  });
  assert.ok(BUILTIN_TOOL_NAMES.has("read"));
  assert.ok(!BUILTIN_TOOL_NAMES.has("fetch_url"));
  const b = categorizeContext(session, { userPrompt: "" });
  assert.ok(b.systemTools.tokens > 0, "read's schema should count as a system tool");
  assert.ok(b.mcpTools.tokens > 0, "fetch_url's schema should count as an mcp tool");
});

t("categorizeContext: classifyTool override changes the split", () => {
  const session = fakeSession({ tools: { read: { name: "read", description: "d", parameters: {} } } });
  const b = categorizeContext(session, { userPrompt: "", classifyTool: () => "mcp" });
  assert.equal(b.systemTools.tokens, 0, "override forces everything into mcpTools");
  assert.ok(b.mcpTools.tokens > 0);
});

t("categorizeContext: percent is null with no context window, computed correctly when one is given", () => {
  const session = fakeSession({ systemPrompt: "x".repeat(400), tools: {} });
  const noWindow = categorizeContext(session, { userPrompt: "" });
  assert.equal(noWindow.systemPrompt.percent, null);
  assert.equal(noWindow.free.tokens, 0, "no window means free space is unknown, reported as 0, not guessed");

  const withWindow = categorizeContext(session, { userPrompt: "", contextWindow: 10_000 });
  assert.equal(withWindow.systemPrompt.tokens, Math.ceil(400 / 4));
  assert.equal(withWindow.systemPrompt.percent, Math.round((withWindow.systemPrompt.tokens / 10_000) * 1000) / 10);
  assert.ok(withWindow.free.tokens > 0 && withWindow.free.tokens < 10_000);
});

t("categorizeContext: messages bucket prefers real usage over a chars estimate when present", () => {
  const session = fakeSession({
    tools: {},
    systemPrompt: "",
    messages: [
      { role: "user", content: "hi", usage: { input: 0, output: 0 } }, // zeroed usage object -- not real evidence
      { role: "assistant", content: "hello there", usage: { input: 500, output: 120 } }, // real
    ],
  });
  const b = categorizeContext(session, { userPrompt: "" });
  // Real usage (500+120) plus the chars-fallback contribution from the
  // zero-usage message's content ("hi" -> ceil(2/4)=1 token).
  assert.equal(b.messages.tokens, 500 + 120 + Math.ceil(2 / 4));
});

t("categorizeContext: no resourceLoader means memoryFiles/skills read as zero, not estimated", () => {
  const session = fakeSession({ tools: {} });
  const b = categorizeContext(session, { userPrompt: "" });
  assert.equal(b.memoryFiles.tokens, 0);
  assert.equal(b.skills.tokens, 0);
});

t("categorizeContext: a resourceLoader that throws degrades to zero rather than crashing the whole breakdown", () => {
  const session = fakeSession({ tools: {} });
  const resourceLoader = {
    getAgentsFiles: () => {
      throw new Error("boom");
    },
    getSkills: () => {
      throw new Error("boom");
    },
  };
  const b = categorizeContext(session, { userPrompt: "", resourceLoader });
  assert.equal(b.memoryFiles.tokens, 0);
  assert.equal(b.skills.tokens, 0);
});

t("categorizeContext: memoryFiles and skills populate for real when a resourceLoader has them", () => {
  const session = fakeSession({ tools: {} });
  const resourceLoader = {
    getAgentsFiles: () => ({ agentsFiles: [{ path: "AGENTS.md", content: "z".repeat(800) }] }),
    getSkills: () => ({ skills: [{ name: "review", description: "d".repeat(200) }] }),
  };
  const b = categorizeContext(session, { userPrompt: "", resourceLoader });
  assert.equal(b.memoryFiles.tokens, Math.ceil(800 / 4));
  assert.equal(b.skills.tokens, Math.ceil(("review".length + 200) / 4));
});

t("categorizeContext: reserved bucket carries the passed-in generation safety margin verbatim", () => {
  const session = fakeSession({ tools: {} });
  const b = categorizeContext(session, { userPrompt: "", reservedTokens: 4096, contextWindow: 100_000 });
  assert.equal(b.reserved.tokens, 4096);
});

t("categorizeContext: total sums every bucket except free", () => {
  const session = fakeSession({ tools: { read: { name: "read", description: "d".repeat(40), parameters: {} } } });
  const b = categorizeContext(session, { userPrompt: "abc", contextWindow: 50_000, reservedTokens: 100 });
  const expected =
    b.messages.tokens + b.systemPrompt.tokens + b.systemTools.tokens + b.mcpTools.tokens +
    b.memoryFiles.tokens + b.skills.tokens + b.reserved.tokens;
  assert.equal(b.total, expected);
  assert.equal(b.free.tokens, 50_000 - expected);
});

console.log(`context-estimate: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
