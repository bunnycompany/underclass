/**
 * Context-window accounting: the guard that would have caught UNDER-36.
 *
 * pi computes `max_completion_tokens = min(maxTokens, max(1, ctx - prompt -
 * 4096))`. An under-declared window therefore collapses generation to ONE
 * token: the model emits it, stops with `finish_reason: "length"`, calls no
 * tool — and the run is recorded as a success with exit 0. That defect shipped
 * once already and was found only by proxy-logging the wire, which no user and
 * no benchmark will ever do.
 *
 * The first test here is the important one: it drives **pi's own**
 * `clampMaxTokensToContext` out of node_modules and asserts our reimplementation
 * agrees. This repo has now shipped two guards written against an assumed SDK
 * shape (UNDER-3's TokenTracker, UNDER-37's detectSilentNoOp), both wrong from
 * the first commit. A copy of someone else's formula is exactly that hazard, so
 * it is pinned to the original rather than to a comment describing it.
 *
 * Run: node packages/under/src/config.test.mjs   (needs a build)
 */
import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { sdkDependency } from "./test-support/sdk-dependency.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist");
if (!existsSync(join(dist, "config.js"))) {
  console.error("build first: npm run build");
  process.exit(2);
}
const {
  generationBudget,
  contextTooSmall,
  contextTooTight,
  PI_CONTEXT_SAFETY_TOKENS,
  MEASURED_MIN_PROMPT_TOKENS,
  MIN_USABLE_GENERATION,
  buildFanOutModelArgs,
  resolveLiveModel,
  servedMaxTokens,
  compactionSettingsForWindow,
  parseDiscoveredModels,
} = await import(join(dist, "config.js"));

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

// Locate pi's real clamp. Skipping is correct if the internal path moves — but
// it must be loud, because a silently skipped equivalence check is worse than
// no check at all.
const { clampMaxTokensToContext: piClamp } = await import(sdkDependency("api/simple-options.js"));

if (!piClamp) {
  console.log("  WARN pi-ai/dist/api/simple-options.js not found — the equivalence check did NOT run");
} else {
  t("generationBudget matches pi's own clampMaxTokensToContext", () => {
    // pi measures the prompt with estimateContextTokens(context); feed it a
    // context whose token estimate we can compare against, by asking pi itself.
    for (const ctx of [0, 4096, 8192, 16384, 32768, 131072]) {
      for (const maxTokens of [1024, 4096, 8192]) {
        // An empty context isolates the arithmetic from the estimator.
        const theirs = piClamp({ contextWindow: ctx }, [], maxTokens);
        const ours = generationBudget(ctx, 0, maxTokens);
        assert.equal(ours, theirs, `ctx=${ctx} maxTokens=${maxTokens}: ours=${ours} pi=${theirs}`);
      }
    }
  });

  t("pi reserves exactly the constant we assume", () => {
    // If pi's CONTEXT_SAFETY_TOKENS ever changes, every threshold below moves.
    const ctx = 32768;
    const theirs = piClamp({ contextWindow: ctx }, [], 1_000_000);
    assert.equal(theirs, ctx - PI_CONTEXT_SAFETY_TOKENS, "pi's safety reserve is no longer 4096");
  });
}

t("the collapse-to-1 table reproduces", () => {
  // Prompt sizes from this repo's telemetry: tokensIn ~= 3187 + 4778 * toolCalls.
  assert.equal(generationBudget(4096, 3187, 4096), 1, "4096 must collapse on turn 0");
  assert.equal(generationBudget(8192, 3187, 4096), 909);
  assert.equal(generationBudget(8192, 7965, 4096), 1, "8192 must collapse by turn 1");
  assert.equal(generationBudget(16384, 12743, 4096), 1);
  assert.equal(generationBudget(32768, 12743, 4096), 4096);
});

t("a window that cannot survive turn 0 is refused", () => {
  const msg = contextTooSmall("ollama/llama3", 4096, 4096);
  assert.ok(msg, "4096 must be refused");
  assert.match(msg, /4096-token context window/);
  assert.match(msg, /servedContext/, "the message must name the fix");
});

t("a window that survives turn 0 but not turn 2 warns, and does not refuse", () => {
  // This is UNKNOWN_CONTEXT, i.e. the shipped default when nothing reports a
  // window. Refusing it would break single-turn runs that genuinely work.
  assert.equal(contextTooSmall("ollama/x", 8192, 4096), null, "8192 must not be a hard refusal");
  const warn = contextTooTight("ollama/x", 8192, 4096);
  assert.ok(warn, "8192 must warn");
  assert.match(warn, /turn 2/);
});

t("a real window is neither refused nor warned", () => {
  for (const ctx of [32768, 131072, 262144]) {
    assert.equal(contextTooSmall("lmstudio/x", ctx, 4096), null, `${ctx} refused`);
    assert.equal(contextTooTight("lmstudio/x", ctx, 4096), null, `${ctx} warned`);
  }
});

t("the two tiers never both fire", () => {
  for (let ctx = 0; ctx <= 40000; ctx += 512) {
    const e = contextTooSmall("x/y", ctx, 4096);
    const w = contextTooTight("x/y", ctx, 4096);
    assert.ok(!(e && w), `ctx=${ctx} produced both a refusal and a warning`);
  }
});

t("an undeclared window (0) mirrors pi's unclamped path and is not refused", () => {
  // Asserting what is TRUE, not what would be nice. `contextWindow <= 0` makes
  // pi skip the clamp entirely and send maxTokens as-is, so there is no
  // collapse-to-1 to guard against and refusing would be wrong. The exposure
  // that remains is different in kind — an unbounded request to a server that
  // may accept less — and belongs to endpoint validation, not to this check.
  assert.equal(generationBudget(0, 99999, 4096), 4096, "ctx<=0 must mirror pi's unclamped path");
  assert.equal(contextTooSmall("custom/unknown", 0, 4096), null, "an unclamped path must not be refused here");
  assert.equal(contextTooTight("custom/unknown", 0, 4096), null);
});

t("A5: a real prompt estimate closes the gap the static floor left open", () => {
  // The wire test proves this end to end; this pins the arithmetic. 8192 with
  // the default floor passes (that blindness is WHY A5 shipped), and the same
  // window with the measured first request (~6,900 tokens of system prompt +
  // 12 tool schemas + task) is refused.
  assert.equal(contextTooSmall("custom/x", 8192, 4096), null, "the floor alone cannot see the tool schemas");
  assert.ok(contextTooSmall("custom/x", 8192, 4096, 6900), "the real estimate must refuse 8192");
  assert.match(contextTooSmall("custom/x", 8192, 4096, 6900), /actual system prompt \+ tool schemas/);
});

t("A5: an estimate below the measured floor is treated as an estimating bug", () => {
  // No real first prompt has ever been under 2,482 tokens; an estimate smaller
  // than that means the estimator broke, and the floor must still protect.
  assert.ok(contextTooSmall("custom/x", 4096, 4096, 10), "a tiny estimate must not bypass the floor");
});

t("A5: contextTooTight projects turn 1 from the real turn 0", () => {
  // 16384 passes the hard check with a 7,100-token first request, but turn 1
  // adds one measured tool-call's growth (~4,778): 16384 − 11878 − 4096 = 410,
  // under the 512 floor. (First written with 6,900, which leaves 610 — the
  // guard was right and the test was wrong, which is worth keeping on record.)
  assert.equal(contextTooSmall("custom/x", 16384, 4096, 7100), null);
  const warn = contextTooTight("custom/x", 16384, 4096, 7100);
  assert.ok(warn, "16384 with a heavy first request must warn about turn 2");
  assert.equal(contextTooTight("custom/x", 32768, 4096, 6900), null, "a real window stays quiet");
});

t("the guard's own constants are self-consistent", () => {
  // If the measured floor ever exceeds what a window must supply, the refusal
  // threshold moves silently. Pin the relationship, not the numbers.
  const minWorkable = MEASURED_MIN_PROMPT_TOKENS + PI_CONTEXT_SAFETY_TOKENS + MIN_USABLE_GENERATION;
  assert.equal(contextTooSmall("x/y", minWorkable, 4096), null, `${minWorkable} should be the first allowed window`);
  assert.ok(contextTooSmall("x/y", minWorkable - 1, 4096), `${minWorkable - 1} should be refused`);
});

// ---- resolveLiveModel: is a candidate model actually being served right now ----
// The validator that lets a stale model-map `delegateModel` be ignored
// instead of breaking fan-out, without deleting the config value.

function providerCatalogue(entries) {
  // entries: { providerName: ["id1", "id2", ...] }
  return (p) => (entries[p] ?? []).map((id) => ({ id }));
}

t("a provider-prefixed name resolves only against that provider", () => {
  const catalogue = providerCatalogue({ lmstudio: ["google/gemma-4-12b"], custom: [] });
  const hit = resolveLiveModel("lmstudio/google/gemma-4-12b", ["lmstudio", "custom"], catalogue);
  assert.deepEqual(hit, { provider: "lmstudio", modelId: "google/gemma-4-12b" });
});

t("a provider-prefixed name naming a provider that isn't live does not fall through to another", () => {
  const catalogue = providerCatalogue({ lmstudio: ["some-model"] });
  // Same bare id happens to exist under lmstudio too -- must not be found there
  // when the caller explicitly named "custom".
  const hit = resolveLiveModel("custom/some-model", ["lmstudio"], catalogue);
  assert.equal(hit, null);
});

t("a bare, namespaced id (no recognized provider prefix) checks every live provider", () => {
  const catalogue = providerCatalogue({ danger: [], lmstudio: ["google/gemma-4-12b"] });
  const hit = resolveLiveModel("google/gemma-4-12b", ["danger", "lmstudio"], catalogue);
  assert.deepEqual(hit, { provider: "lmstudio", modelId: "google/gemma-4-12b" });
});

t("a stale value matching nothing live resolves to null", () => {
  const catalogue = providerCatalogue({ lmstudio: ["google/gemma-4-26b-a4b-qat"] });
  // The exact stale value that broke fan-out live tonight.
  const hit = resolveLiveModel("google/gemma-4-31b-it", ["lmstudio"], catalogue);
  assert.equal(hit, null);
});

// ---- buildFanOutModelArgs: fan_out children need a ROUTE, not just a name ----
// Live-reproduced: every fan_out child failed "not found in providers"
// because the old code built only `-m <model>`, never `--base-url`/
// `--api-key`. Takes an already-resolved provider/model (the caller runs a
// configured delegateModel through resolveLiveModel first) rather than a raw
// delegateModel string, so this has exactly one job left: attach the route a
// "custom" provider needs.

t("--free wins over the model, but the resolved key still travels with children", () => {
  // A deliberately-chosen account (e.g. a paid one, used specifically for its
  // much higher free-tier cap) must not get silently dropped in favor of
  // each child re-resolving to a possibly-different saved/env default.
  const args = buildFanOutModelArgs({
    free: true,
    provider: "custom",
    modelId: "google/gemma-4-31b-it:free",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-x",
  });
  assert.deepEqual(args, ["--free", "--api-key", "sk-or-x"]);
});

t("--free with no resolved key at all stays bare (nothing to forward)", () => {
  const args = buildFanOutModelArgs({ free: true, provider: "custom", modelId: "google/gemma-4-31b-it:free" });
  assert.deepEqual(args, ["--free"]);
});

t("a custom provider gets its model AND its route", () => {
  const args = buildFanOutModelArgs({
    free: false,
    provider: "custom",
    modelId: "google/gemma-4-31b-it:free",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-x",
  });
  assert.deepEqual(args, [
    "-m",
    "custom/google/gemma-4-31b-it:free",
    "--base-url",
    "https://openrouter.ai/api/v1",
    "--api-key",
    "sk-or-x",
  ]);
});

t("a non-custom provider never gets base-url/api-key it doesn't need", () => {
  const args = buildFanOutModelArgs({
    free: false,
    provider: "lmstudio",
    modelId: "google/gemma-4-12b",
    baseUrl: "https://openrouter.ai/api/v1", // present but irrelevant to lmstudio
    apiKey: "sk-or-x",
  });
  assert.deepEqual(args, ["-m", "lmstudio/google/gemma-4-12b"]);
});

t("custom provider with no known base-url/api-key still names the model, adds nothing false", () => {
  const args = buildFanOutModelArgs({ free: false, provider: "custom", modelId: "some-model" });
  assert.deepEqual(args, ["-m", "custom/some-model"]);
});

// ---- servedMaxTokens: trust the endpoint's own generation cap when reported ----
// Live-reproduced starvation: overnight's plan step on a reasoning model burned
// exactly 8192 output tokens on hidden reasoning, twice, and never emitted its
// JSON answer -- while the catalogue advertised 131,072 the whole time.

t("an endpoint-reported cap beats the 8192 default (the ox-alpha case)", () => {
  // ox-alpha: ctx 1,048,576, catalogue maxCompletionTokens 131,072.
  assert.equal(servedMaxTokens(1_048_576, 131_072), 131_072);
});

t("llama.cpp active n_ctx is discovered without mistaking n_ctx_train for served context", () => {
  assert.deepEqual(
    parseDiscoveredModels([
      { id: "qwen-unc", meta: { n_ctx: 262144 } },
      { id: "short-runtime", context_length: 65536, meta: { n_ctx: 8192 } },
      { id: "catalogue", context_length: 131072 },
      { id: "embedding-model", meta: { n_ctx: 262144 } },
    ]),
    [
      { id: "qwen-unc", contextWindow: 262144 },
      { id: "short-runtime", contextWindow: 8192 },
      { id: "catalogue", contextWindow: 131072 },
    ],
  );
});

t("no reported cap keeps today's exact formula", () => {
  assert.equal(servedMaxTokens(1_048_576), 8192); // big window, unreported: unchanged default
  assert.equal(servedMaxTokens(8192), 2048); // small window: ctx/4 as before
  assert.equal(servedMaxTokens(2048), 1024); // floor holds
});

t("Splash prompt-progress support is identified by the served catalogue, not a model name", () => {
  assert.deepEqual(parseDiscoveredModels([{ id: "resident", owned_by: "splash" }, { id: "splash-named-model", owned_by: "other" }]),
    [{ id: "resident", promptProgress: "splash" }, { id: "splash-named-model" }]);
});

t("discovery preserves advertised vision and generation caps without guessing from names", () => {
  assert.deepEqual(parseDiscoveredModels([
    { id: "vision", architecture: { input_modalities: ["text", "image"] }, top_provider: { max_completion_tokens: 16384 } },
    { id: "local", capabilities: { vision: true } },
    { id: "vision-sounding-name-only" },
  ]), [
    { id: "vision", input: ["text", "image"], maxCompletionTokens: 16384 },
    { id: "local", input: ["text", "image"] },
    { id: "vision-sounding-name-only" },
  ]);
});

t("SWE completion override can test reasoning headroom but respects endpoint and context caps", () => {
  assert.equal(servedMaxTokens(262_144, undefined, 32_768), 32_768);
  assert.equal(servedMaxTokens(32_768, undefined, 32_768), 8_192);
  assert.equal(servedMaxTokens(262_144, 16_384, 32_768), 16_384);
});

t("a reported cap is still bounded by ctx/4 so a prompt can't be crowded out", () => {
  assert.equal(servedMaxTokens(65_536, 131_072), 16_384);
});

t("compaction defaults are fitted to an 8K window without persistence", () => {
  const saved = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };
  assert.deepEqual(compactionSettingsForWindow(saved, 8192), {
    enabled: true,
    reserveTokens: 1638,
    keepRecentTokens: 2867,
  });
  assert.deepEqual(saved, { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 });
});

t("compaction fitting preserves sensible and larger-window settings", () => {
  const tuned = { enabled: true, reserveTokens: 1024, keepRecentTokens: 2048 };
  assert.equal(compactionSettingsForWindow(tuned, 8192), tuned);
  const defaults = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };
  assert.equal(compactionSettingsForWindow(defaults, 32_768), defaults);
  assert.equal(compactionSettingsForWindow(defaults, 0), defaults);
});

console.log(`config: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
