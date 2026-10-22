import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";

// api.danger.plus is the inference gateway. (danger.plus/api/v1 is the site's
// placeholder: it answers, ignores tool_choice, and serves no real model — so
// pointing here matters, and `under doctor` will tell you which one you hit.)
export const UNDER_VERSION = "0.0.1-alpha.2";
export const DEFAULT_DANGER_BASE = "https://api.danger.plus/v1";
// The gateway is a LiteLLM proxy: /models lists the whole catalog, but only
// models with a *running instance* answer — a listed id can 404 with "No
// instance found". So the default is a **server-side router alias**, not a
// specific model id: a concrete id gets rotated out of the catalog and then
// every bare run 404s (which is exactly what happened to the previous default).
// `default_model` is the gateway's own stable alias — verified completing
// 2026-08-12 — and `under doctor` sweeps the live catalog to show what is
// actually serving right now.
export const DEFAULT_DANGER_MODEL = "default_model";
// Narrowly scoped to shell/assist.ts's completion path (Tab-on-prose, `danger
// why`/`edit`), which needs SOME fallback so a 401 does not read as "the
// model had no opinion" (see that file's own comment on the bug this fixed).
// NOT used to auto-select api.danger.plus as this package's default agent
// provider anymore — GO-LIVE.md §2.1 / root CLAUDE.md P5-2: api.danger.plus
// answers unauthenticated GET routes with no key check at all, so shipping a
// shared guest key as the zero-configuration default meant every fresh
// `npm install -g underclass && under "task"` silently sent code to a public,
// unauthenticated gateway. A real key (DANGER_API_KEY/UNDERCLASS_API_KEY) is
// now required before the danger provider is even probed, let alone
// auto-selected — see mayUseDanger and liveProviders below.
export const DEFAULT_GUEST_KEY = "danger_token_guest_mode";

/**
 * The API key for a self-hosted / custom endpoint, resolved once.
 *
 * This exists because the key was threaded by hand on every path and got
 * dropped on three of them in a single day: `danger`'s shellEndpoint attached
 * it on one branch of three, the ARC bench harness had no key support at all,
 * and model-map tier routing (index.ts) set baseUrl + provider but never the
 * key — so `under` with a configured model map 401'd against any authenticated
 * endpoint unless you also passed --api-key by hand. Each was invisible to unit
 * tests for the same reason: a stub endpoint never 401s.
 *
 * Precedence: an explicit flag beats the environment, and the danger-specific
 * name beats the generic ones so a user configuring THIS tool does not have to
 * know it speaks OpenAI's dialect underneath.
 */
export function resolveApiKey(explicit?: string): string | undefined {
  return (
    explicit ??
    process.env.DANGER_API_KEY ??
    process.env.UNDERCLASS_API_KEY ??
    process.env.OPENAI_API_KEY ??
    undefined
  );
}
export const LMSTUDIO_BASE = process.env.UNDERCLASS_LMSTUDIO_BASE ?? "http://localhost:1234/v1";
export const OLLAMA_BASE = process.env.UNDERCLASS_OLLAMA_BASE ?? "http://localhost:11434/v1";

export interface UnderOptions {
  model?: string; // "provider/model" or bare model id
  provider?: string; // danger | lmstudio | ollama | custom
  baseUrl?: string;
  apiKey?: string;
}

export interface ProviderPreset {
  baseUrl: string;
  authEnv?: string;
  defaultModel?: string;
  toolCalling?: boolean;
  notes?: string;
  privacy?: string;
}

let presetCache: Record<string, ProviderPreset> | null = null;

/**
 * Shipped connection presets for known OpenAI-compatible endpoints, so getting
 * started is `--provider groq` rather than copy-pasting a base URL and guessing
 * which env var holds the key. Provider catalogs move faster than a checked-in
 * file, so `under doctor` re-verifies rather than trusting these.
 */
export function loadPresets(): Record<string, ProviderPreset> {
  if (presetCache) return presetCache;
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    // dist/ and src/ both resolve: the JSON is copied next to the build output.
    for (const candidate of [join(here, "data", "providers.json"), join(here, "..", "src", "data", "providers.json")]) {
      if (existsSync(candidate)) {
        presetCache = JSON.parse(readFileSync(candidate, "utf8")) as Record<string, ProviderPreset>;
        return presetCache;
      }
    }
  } catch {
    /* presets are a convenience, never a hard dependency */
  }
  presetCache = {};
  return presetCache;
}

export function underDir(): string {
  const dir = join(homedir(), ".underclass");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

/** Isolated pi agentDir so under never touches a user's ~/.pi setup. */
export function piAgentDir(): string {
  const dir = join(underDir(), "pi");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

interface ProviderConfig {
  name?: string;
  baseUrl: string;
  api: string;
  apiKey?: string;
  headers?: Record<string, string>;
  compat?: Record<string, boolean>;
  models: Array<{
    id: string;
    name?: string;
    reasoning?: boolean;
    input?: string[];
    contextWindow?: number;
    maxTokens?: number;
    cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  }>;
}

export const KNOWN_PROVIDERS = ["danger", "lmstudio", "ollama", "custom"];

/**
 * Strip a leading provider prefix, if and only if it is one. Model ids are
 * routinely namespaced (mlx-community/Qwen3-…, google/gemma-4-12b), so a blind
 * split on "/" mangles them into ids the server has never heard of.
 */
export function bareModelId(model: string): string {
  const at = model.indexOf("/");
  if (at === -1) return model;
  return KNOWN_PROVIDERS.includes(model.slice(0, at)) ? model.slice(at + 1) : model;
}

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const LOCAL_COMPAT = { supportsDeveloperRole: false, supportsReasoningEffort: false };

async function discoverModels(baseUrl: string, timeoutMs = 2000, apiKey?: string): Promise<DiscoveredModel[]> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/models`, {
      signal: AbortSignal.timeout(timeoutMs),
      ...(apiKey ? { headers: { authorization: `Bearer ${apiKey}` } } : {}),
    });
    if (!res.ok) return [];
    // `context_length` is not in the OpenAI spec, but OpenRouter and several
    // other gateways report it here — and it is the only context signal they
    // give, since `discoverContextWindows()` probes LM Studio's own
    // /api/v0/models route which they do not have.
    //
    // Without this, any such endpoint fell through to UNKNOWN_CONTEXT = 8192,
    // pi budgeted generation out of that, and a fat agent prompt left
    // max_completion_tokens: 1 — one token out, no tool calls, nothing done.
    // Caught live against OpenRouter on a model that actually serves 262,144.
    const json = (await res.json()) as {
      data?: Array<{
        id: string;
        context_length?: number;
        top_provider?: { context_length?: number };
        // llama.cpp's OpenAI-compatible endpoint reports its active context
        // here (alongside n_ctx_train, which is only the model's maximum).
        meta?: { n_ctx?: number };
      }>;
    };
    return parseDiscoveredModels(json.data ?? []);
  } catch {
    return [];
  }
}

/** Parse context signals shared by gateways and llama.cpp's /v1/models. */
export function parseDiscoveredModels(
  models: Array<{
    id: string;
    owned_by?: string;
    context_length?: number;
    top_provider?: { context_length?: number; max_completion_tokens?: number };
    meta?: { n_ctx?: number };
    architecture?: { input_modalities?: string[] };
    input_modalities?: string[];
    capabilities?: { vision?: boolean };
  }>,
): DiscoveredModel[] {
  return models
    .filter((m) => !/embed|embedding/i.test(m.id))
    .map((m) => {
      // `top_provider.context_length` FIRST. `context_length` is the model's
      // theoretical maximum across every provider serving it;
      // `top_provider.context_length` is what the endpoint you will actually
      // hit serves. They differ, and the same API returns different values
      // depending on the query: for `poolside/laguna-s-2.1:free`,
      // /models?supported_parameters=tools reports context_length 1,048,576
      // with top_provider 262,144, while plain /models reports 262,144 for
      // both. Verified 2026-08-06.
      //
      // Declaring the larger number is UNDER-36 with the sign flipped: pi
      // budgets generation AND compaction from the declared window, so an
      // over-declaration means it declines to compact and the provider
      // rejects the request. A measurement outranks an advertisement.
      // Prefer the endpoint's actual active context to catalogue-level
      // claims. llama.cpp calls this `meta.n_ctx`; n_ctx_train is omitted
      // deliberately because it is not what this server is serving.
      const ctx = m.meta?.n_ctx ?? m.top_provider?.context_length ?? m.context_length;
      const modalities = m.architecture?.input_modalities ?? m.input_modalities;
      const vision = modalities?.includes("image") || m.capabilities?.vision === true;
      const cap = m.top_provider?.max_completion_tokens;
      return { id: m.id,
        ...(m.owned_by === "splash" ? { promptProgress: "splash" as const } : {}),
        ...(typeof ctx === "number" && ctx > 0 ? { contextWindow: ctx } : {}),
        ...(vision ? { input: ["text", "image"] as Array<"text" | "image"> } : {}),
        ...(typeof cap === "number" && Number.isFinite(cap) && cap > 0 ? { maxCompletionTokens: cap } : {}),
      };
    });
}

/**
 * A discovered model, with its SERVED context window when the server reports it.
 *
 * This matters more than it looks. Declaring a context window we did not measure
 * is how an agent overflows silently: pi's compaction decides when to compact
 * from this number, so telling it 32K about an endpoint serving 8K guarantees the
 * overflow it exists to prevent. Measured on this machine — LM Studio served
 * `gemma-4-12b-it` at 8192 while we claimed 32768.
 *
 * Order of trust: what the server reports → what the model map recorded from
 * observed behaviour → a deliberately small floor.
 */
export interface DiscoveredModel {
  id: string;
  promptProgress?: "splash";
  input?: Array<"text" | "image">;
  contextWindow?: number;
  /** Generation cap the ENDPOINT itself reports (e.g. OpenRouter's top_provider.max_completion_tokens). */
  maxCompletionTokens?: number;
}

/** Conservative when nothing is known: too small merely compacts early; too large corrupts the run. */
const UNKNOWN_CONTEXT = 8192;

/**
 * Per-generation maxTokens for a model.
 *
 * The 8192 default ceiling exists so an agent turn can always finish a tool
 * call — but on a REASONING model it is a starvation bug, live-reproduced:
 * overnight's plan step on stealth/ox-alpha burned exactly 8192 output tokens
 * on hidden reasoning twice in a row and was truncated before emitting one
 * character of its JSON answer ("the reply contained no JSON object at all"),
 * while the endpoint's own catalogue advertised a 131,072 completion cap the
 * whole time. So when the endpoint REPORTS its own cap, trust it (still
 * bounded by ctx/4 so a long prompt can't be left without room to answer);
 * the hardcoded 8192 remains only for endpoints that report nothing.
 */
export function servedMaxTokens(ctx: number, served?: number, requested?: number): number {
  const endpointOrRequested = served === undefined ? (requested ?? 8192) :
    requested === undefined ? served : Math.min(served, requested);
  return Math.max(1024, Math.min(endpointOrRequested, Math.floor(ctx / 4)));
}

export interface CompactionWindowSettings {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
}

/**
 * Keep Pi's automatic compaction usable on small-context models.
 *
 * Its defaults (16K reserve / 20K recent) are larger than common 8K and 16K
 * served windows. In that case threshold compaction has no useful room to
 * summarize history before the next request overflows. Only adapt settings
 * that consume at least 75% of the known window; normal larger-window and
 * user-tuned configurations pass through unchanged. Callers apply this to an
 * in-memory SettingsManager override, never to persisted user settings.
 */
export function compactionSettingsForWindow(
  settings: CompactionWindowSettings,
  contextWindow: number,
): CompactionWindowSettings {
  if (!Number.isFinite(contextWindow) || contextWindow < 1024) return settings;
  const reserveTooLarge = settings.reserveTokens >= contextWindow * 0.75;
  const recentTooLarge = settings.keepRecentTokens >= contextWindow * 0.75;
  if (!reserveTooLarge && !recentTooLarge) return settings;
  return {
    ...settings,
    reserveTokens: reserveTooLarge ? Math.max(256, Math.floor(contextWindow * 0.2)) : settings.reserveTokens,
    keepRecentTokens: recentTooLarge ? Math.max(512, Math.floor(contextWindow * 0.35)) : settings.keepRecentTokens,
  };
}

function localModelEntries(models: Array<string | DiscoveredModel>, mapped?: Record<string, number>): ProviderConfig["models"] {
  const requestedMax = Number(process.env.UNDER_SWE_MAX_COMPLETION_TOKENS);
  const requestedOverride = Number.isSafeInteger(requestedMax) && requestedMax >= 1024 ? requestedMax : undefined;
  return models.map((m) => {
    const model: DiscoveredModel = typeof m === "string" ? { id: m } : m;
    const ctx = model.contextWindow ?? mapped?.[model.id] ?? UNKNOWN_CONTEXT;
    return {
      id: model.id,
      input: model.input ?? ["text"],
      reasoning: false,
      contextWindow: ctx,
      maxTokens: servedMaxTokens(ctx, model.maxCompletionTokens, requestedOverride),
      cost: ZERO_COST,
    };
  });
}

/**
 * Ask a server what context it is actually serving.
 *
 * LM Studio exposes `loaded_context_length` on its native /api/v0/models route
 * (the OpenAI-compatible /v1/models does not carry it). Anything else returns
 * nothing and callers fall back.
 */
async function discoverContextWindows(baseUrl: string, timeoutMs = 3000): Promise<Record<string, number>> {
  const root = baseUrl.replace(/\/v1\/?$/, "").replace(/\/$/, "");
  try {
    const res = await fetch(`${root}/api/v0/models`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return {};
    const json = (await res.json()) as { data?: Array<{ id: string; loaded_context_length?: number; max_context_length?: number }> };
    const out: Record<string, number> = {};
    for (const m of json.data ?? []) {
      // loaded_context_length is what is SERVED right now; max_context_length is
      // what the weights allow and is not a promise about this session.
      const ctx = m.loaded_context_length;
      if (typeof ctx === "number" && ctx > 0) out[m.id] = ctx;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Ask Ollama what context its loaded models are actually serving.
 *
 * Ollama's OpenAI-compatible `/v1/models` carries no context field at all, and
 * this was never called for it — so every Ollama model was declared
 * `UNKNOWN_CONTEXT`. Its native `/api/ps` reports `context_length` per loaded
 * model (documented at `docs/LOCAL-MODEL-PAIN.md`), which is the served number,
 * not the weights' maximum.
 *
 * Only loaded models appear, which is the right scope: an unloaded model has no
 * served context to report, and guessing one is how UNDER-36 happened.
 */
async function discoverOllamaContext(baseUrl: string, timeoutMs = 3000): Promise<Record<string, number>> {
  const root = baseUrl.replace(/\/v1\/?$/, "").replace(/\/$/, "");
  try {
    const res = await fetch(`${root}/api/ps`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return {};
    const json = (await res.json()) as { models?: Array<{ name?: string; model?: string; context_length?: number }> };
    const out: Record<string, number> = {};
    for (const m of json.models ?? []) {
      const ctx = m.context_length;
      if (typeof ctx !== "number" || ctx <= 0) continue;
      // Ollama names a model both ways depending on the route; record both so
      // whichever id /v1/models handed us finds its window.
      for (const id of [m.name, m.model]) if (id) out[id] = ctx;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * pi's own clamp, reproduced so we can ask the question *before* the first call.
 *
 * `clampMaxTokensToContext` in `pi-ai/dist/api/simple-options.js`:
 *   available = contextWindow - promptTokens - 4096
 *   maxTokens = min(maxTokens, max(1, available))
 * Verified against node_modules rather than inferred — this repo has shipped two
 * guards written against an assumed SDK shape, and both were wrong from the
 * first commit.
 */
export const PI_CONTEXT_SAFETY_TOKENS = 4096;

export function generationBudget(contextWindow: number, promptTokens: number, maxTokens: number): number {
  if (contextWindow <= 0) return Math.max(1, maxTokens);
  return Math.min(maxTokens, Math.max(1, contextWindow - promptTokens - PI_CONTEXT_SAFETY_TOKENS));
}

/**
 * Smallest first-turn prompt this repo has ever actually recorded.
 *
 * From `~/.underclass/runs.jsonl`: min `tokensIn` 2482, p10 4266, and the fitted
 * intercept `tokensIn ≈ 3187 + 4778 × toolCalls` sits between them. Using the
 * *minimum* keeps the check below conservative — it refuses only configurations
 * that cannot work even for the smallest prompt this agent has ever sent.
 */
export const MEASURED_MIN_PROMPT_TOKENS = 2482;

/**
 * Fitted per-tool-call prompt growth from the same telemetry:
 * tokensIn ≈ 3187 + 4778 × toolCalls (R² 0.9974). Used to project turn 1 from
 * a real turn-0 estimate instead of a static guess.
 */
export const MEASURED_TOKENS_PER_TOOLCALL = 4778;

/** Below this, a "reply" cannot contain a tool call, so the run is a no-op. */
export const MIN_USABLE_GENERATION = 512;

/**
 * Why a declared context window is unusable, or null when it is fine.
 *
 * `max_completion_tokens: 1` is the UNDER-36 signature verbatim: the model emits
 * one token, stops with `finish_reason: "length"`, calls no tool — and the run
 * was recorded as a success. It is knowable before the first request and costs
 * nothing to check, which is the whole argument for checking it.
 *
 * A starved budget on this model family does not even yield a short answer: both
 * local models reported 197 of 200 completion tokens as `reasoning_tokens` on a
 * plain listing task. A budget under a few hundred tokens looks exactly like a
 * model that cannot use tools.
 */
export function contextTooSmall(
  modelId: string,
  contextWindow: number,
  maxTokens: number,
  promptTokens?: number,
): string | null {
  // The static floor alone was A5's blind spot: the 12-tool registration costs
  // ~2,950 prompt tokens the floor never counted, so the shipped default (8192
  // window, full toolset) put max_completion_tokens: 151 on the wire while this
  // guard said fine. Callers that know the real first request pass its estimate;
  // the floor remains as a lower bound because an estimate below the smallest
  // prompt ever recorded is an estimating bug, not a small prompt.
  const prompt = Math.max(MEASURED_MIN_PROMPT_TOKENS, promptTokens ?? 0);
  const budget = generationBudget(contextWindow, prompt, maxTokens);
  if (budget >= MIN_USABLE_GENERATION) return null;
  return (
    `'${modelId}' is declared with a ${contextWindow}-token context window, which leaves ` +
    `${budget} token(s) to generate with once the prompt (~${prompt} tokens` +
    `${promptTokens ? ", measured from the actual system prompt + tool schemas" : ", measured smallest ever recorded"}) ` +
    `and pi's ${PI_CONTEXT_SAFETY_TOKENS}-token reserve are subtracted.\n` +
    `  A run like that emits one token, stops on 'length', calls no tool, and looks like success.\n` +
    `  Fix it one of these ways:\n` +
    `    - load the model with a larger context in your server (LM Studio: raise the loaded\n` +
    `      context length; Ollama: OLLAMA_CONTEXT_LENGTH or a Modelfile num_ctx)\n` +
    `    - record the real window in .underclass/model-map.json:\n` +
    `        { "models": { "${modelId}": { "servedContext": 32768 } } }`
  );
}

/**
 * A window that survives turn 0 but cannot sustain an agent run.
 *
 * `tokensIn ≈ 3187 + 4778 × toolCalls` over this repo's telemetry (R² 0.9974),
 * so turn 1 costs ~7965 prompt tokens. A 8192-token window yields 909
 * generation tokens on turn 0 and exactly **1** from turn 1 onward — it starts
 * working and then silently stops, which is harder to diagnose than never
 * starting. `UNKNOWN_CONTEXT` is 8192, so this is the shipped default whenever
 * nothing reports a window.
 *
 * A warning rather than a refusal: a user who knows their model may genuinely
 * want a single-turn run, and refusing that would be this repo's other recurring
 * mistake — a guard that is wrong in the safe direction is still wrong.
 */
export const MEASURED_TURN1_PROMPT_TOKENS = 7965;

export function contextTooTight(
  modelId: string,
  contextWindow: number,
  maxTokens: number,
  promptTokens?: number,
): string | null {
  if (contextTooSmall(modelId, contextWindow, maxTokens, promptTokens)) return null; // already a hard error
  // Turn 1 projected from the real turn 0 when we have it: first prompt plus
  // one measured tool-call's worth of growth. The static figure remains the
  // fallback for callers that estimate nothing.
  const turn1 = promptTokens
    ? Math.max(MEASURED_MIN_PROMPT_TOKENS, promptTokens) + MEASURED_TOKENS_PER_TOOLCALL
    : MEASURED_TURN1_PROMPT_TOKENS;
  const budget = generationBudget(contextWindow, turn1, maxTokens);
  if (budget >= MIN_USABLE_GENERATION) return null;
  return (
    `'${modelId}' has a ${contextWindow}-token window. That is enough for the first turn, but by ` +
    `turn 2 (~${turn1} prompt tokens) it leaves ${budget} token(s) ` +
    `to generate with — the run will stop calling tools partway through and still report success. ` +
    `Raise the served context, or set servedContext in .underclass/model-map.json.`
  );
}

/**
 * Generate ~/.underclass/pi/models.json from env + discovered local servers.
 * Returns provider ids that actually have models.
 */
export async function writeModelsJson(
  opts: UnderOptions,
  extra: {
    sessionId?: string;
    extraFreeModels?: Array<{ id: string; contextWindow: number; maxCompletionTokens?: number }>;
  } = {},
): Promise<{
  modelsPath: string;
  authPath: string;
  liveProviders: string[];
  providerBaseUrls: Record<string, string>;
  promptProgressModels: string[];
}> {
  const dir = piAgentDir();
  const providers: Record<string, ProviderConfig> = {};
  const liveProviders: string[] = [];
  const promptProgressModels: string[] = [];
  const rememberProgress = (provider: string, models: DiscoveredModel[]) => {
    for (const m of models) if (m.promptProgress === "splash") promptProgressModels.push(`${provider}/${m.id}`);
  };

  // servedContext recorded in the model map. `learn.ts` has been proposing this
  // from observed overflows all along and nothing read it — so a ceiling the
  // tool had already inferred was being discarded every run.
  const mappedContexts: Record<string, number> = (() => {
    const out: Record<string, number> = {};
    try {
      for (const file of [join(underDir(), "model-map.json"), join(process.cwd(), ".underclass", "model-map.json")]) {
        if (!existsSync(file)) continue;
        const map = JSON.parse(readFileSync(file, "utf8")) as { models?: Record<string, { servedContext?: number }> };
        for (const [key, entry] of Object.entries(map.models ?? {})) {
          if (entry?.servedContext) out[bareModelId(key)] = entry.servedContext;
        }
      }
    } catch {
      /* a broken map must not break provider config */
    }
    return out;
  })();

  const dangerBase = process.env.UNDERCLASS_API_BASE ?? DEFAULT_DANGER_BASE;
  // No DEFAULT_GUEST_KEY fallback here — a shared guest key is not "a key the
  // user provided", and the whole point of gating on dangerKey below is that
  // this branch means "the user gave us nothing to authenticate with".
  const dangerKey = opts.apiKey ?? process.env.DANGER_API_KEY ?? process.env.UNDERCLASS_API_KEY;
  const dangerModel = process.env.UNDERCLASS_MODEL ?? DEFAULT_DANGER_MODEL;
  const zeroEndpoint = process.env.UNDERCLASS_ZERO_ENDPOINT ?? process.env.ZERO_ENDPOINT;

  // Ask the endpoint what it serves rather than assuming one hardcoded id — the
  // gateway fronts many backends and those were previously invisible.
  //
  // But only when it could actually be used: probing it while the user asked for
  // a local provider is unconditional egress they did not request. It reveals no
  // code, yet a private-by-default tool should not contact a remote host on a
  // `--lmstudio` run at all. Extended to require a real key too (GO-LIVE.md
  // §2.1): a user with no key never contacts the gateway at all, full stop —
  // not even to probe what it serves.
  const mayUseDanger =
    !!dangerKey &&
    !opts.baseUrl &&
    (!opts.provider || opts.provider === "danger") &&
    !/^(lmstudio|ollama|custom)\//.test(opts.model ?? "");
  const [lmCtx, lmModels, ollamaModels, ollamaCtx, dangerDiscovered] = await Promise.all([
    discoverContextWindows(LMSTUDIO_BASE),
    discoverModels(LMSTUDIO_BASE),
    discoverModels(OLLAMA_BASE),
    // Ollama's /v1/models carries no context field, so without this every Ollama
    // model was declared UNKNOWN_CONTEXT — 8192 — and pi's clamp then collapsed
    // generation to 1 token on turn 1. This is the same defect as UNDER-36, on a
    // different provider.
    discoverOllamaContext(OLLAMA_BASE),
    mayUseDanger && dangerKey ? discoverModels(dangerBase, 4000, dangerKey) : Promise.resolve([]),
  ]);
  // The configured/default model stays first so it remains the default pick,
  // and still works when discovery is unavailable.
  const dangerIds: DiscoveredModel[] = [
    { id: dangerModel },
    ...dangerDiscovered.filter((m) => m.id !== dangerModel),
  ];
  rememberProgress("lmstudio", lmModels);
  rememberProgress("ollama", ollamaModels);
  rememberProgress("danger", dangerDiscovered);

  providers.danger = {
    name: "danger.plus",
    baseUrl: dangerBase,
    api: "openai-completions",
    // Still configured (so an explicit `--provider danger --api-key <key>`
    // or `-m danger/<model>` resolves) even with no key on hand — "none" is
    // the same not-yet-authenticated placeholder the custom provider uses,
    // and it is never contacted implicitly: see mayUseDanger/liveProviders.
    apiKey: dangerKey ?? "none",
    compat: LOCAL_COMPAT,
    headers: {
      // The SDK's own "OpenAI/JS x.y.z" user agent is rejected by some WAFs
      // (api.danger.plus returns 403 on that UA alone — every other value gets
      // 200), which presents as an auth failure and is very hard to diagnose.
      "User-Agent": `underclass/${UNDER_VERSION}`,
      ...(zeroEndpoint ? { "x-zero-endpoint": zeroEndpoint } : {}),
    },
    models: dangerIds.map((m) => ({
      id: m.id,
      input: ["text"],
      reasoning: false,
      // Prefer what the gateway reported over the 128K assumption.
      contextWindow: m.contextWindow ?? mappedContexts[m.id] ?? 128000,
      maxTokens: 8192,
      cost: ZERO_COST,
    })),
  };
  // Only live (auto-selectable) with a real key — see the constant's own
  // comment and mayUseDanger above. Still resolvable by an explicit
  // --provider danger/-m danger/... either way, since providers.danger is
  // always populated above.
  if (dangerKey) liveProviders.push("danger");

  // Local endpoints usually need no key, but an authenticated proxy might:
  // honor --api-key here instead of only routing it to danger.plus.
  if (lmModels.length > 0) {
    providers.lmstudio = {
      name: "LM Studio",
      baseUrl: LMSTUDIO_BASE,
      api: "openai-completions",
      apiKey: opts.apiKey ?? "lmstudio",
      compat: LOCAL_COMPAT,
      models: localModelEntries(lmModels, { ...lmCtx, ...mappedContexts }),
    };
    liveProviders.push("lmstudio");
  }

  if (ollamaModels.length > 0) {
    providers.ollama = {
      name: "Ollama",
      baseUrl: OLLAMA_BASE,
      api: "openai-completions",
      apiKey: opts.apiKey ?? "ollama",
      compat: LOCAL_COMPAT,
      // Same order of trust as lmstudio: what the server reports, then the map
      // as an authoritative override (that is what `servedContext` is for).
      models: localModelEntries(ollamaModels, { ...ollamaCtx, ...mappedContexts }),
    };
    liveProviders.push("ollama");
  }

  if (opts.baseUrl) {
    // A custom endpoint gets the same context discovery as the named local
    // providers. Without this it fell through to UNKNOWN_CONTEXT (8192), and
    // because pi budgets generation out of the declared window, a fat agent
    // prompt left `max_completion_tokens: 1` — the model emitted one token,
    // stopped with finish_reason "length", called no tools, and the run was
    // recorded as a success that changed nothing. Every `--base-url` run was
    // silently a no-op. See the guard in index.ts that now makes that loud.
    // Two sources, because they cover different servers. LM Studio reports the
    // SERVED window on its native /api/v0/models; OpenRouter and similar
    // gateways report `context_length` on the standard /v1/models. Ask both.
    //
    // And ask ALWAYS — not only when no model was named. The `-m` path used to
    // skip discovery entirely and hand `localModelEntries` a bare string, so any
    // explicitly-chosen model on a custom endpoint got UNKNOWN_CONTEXT = 8192.
    // Verified live: `-m custom/poolside/laguna-s-2.1:free` declared 8192 for a
    // model serving 262,144, which collapsed max_completion_tokens to 1.
    const [customCtx, discovered] = await Promise.all([
      discoverContextWindows(opts.baseUrl),
      discoverModels(opts.baseUrl, 8000, resolveApiKey(opts.apiKey)),
    ]);
    const fromCatalogue: Record<string, number> = {};
    rememberProgress("custom", discovered);
    for (const m of discovered) if (m.contextWindow) fromCatalogue[m.id] = m.contextWindow;
    // Precedence: an explicit model-map servedContext beats a server's own
    // claim, which beats a catalogue listing. The map is where a human records
    // what they measured, and a measurement outranks an advertisement.
    const contexts = { ...fromCatalogue, ...customCtx, ...mappedContexts };
    // App attribution: without HTTP-Referer, OpenRouter creates no app page and
    // every token under spends there is invisible in rankings/analytics — this
    // was silently true until now (verified: zero hits for HTTP-Referer/X-Title
    // anywhere in this tree before this change). Header names and behavior
    // confirmed directly against OpenRouter's own current docs, not assumed:
    // X-OpenRouter-Title is the live convention (plain X-Title is kept only as
    // a legacy alias), and X-OpenRouter-Categories is a real, separate field.
    //
    // X-Under-Session carries this run's own session id (a crypto-random UUID
    // from pi's SessionManager, already used locally to join a run record to
    // its full trace under ~/.underclass/sessions) so a specific local session
    // can be correlated with specific outbound requests later. This is NOT
    // OpenRouter's own "user" field — that is a request-BODY field for THEIR
    // abuse detection, and pi's SDK exposes no hook to set extra body fields on
    // a completion request (ProviderConfig here has headers, not a body-param
    // passthrough). A header is what is actually reachable today.
    const isOpenRouter = /openrouter\.ai/i.test(opts.baseUrl);
    // Dynamic import: login.ts imports underDir from this file, so a static
    // import here would be circular. Only resolved when isOpenRouter, so an
    // unrelated custom endpoint never even touches this.
    const savedOpenRouterKey = isOpenRouter ? (await import("./login.js")).savedApiKey("openrouter") : undefined;
    providers.custom = {
      name: "Custom endpoint",
      baseUrl: opts.baseUrl,
      api: "openai-completions",
      // resolveApiKey()'s chain is deliberately generic (DANGER_API_KEY,
      // UNDERCLASS_API_KEY, OPENAI_API_KEY) and does not know the target host,
      // so it never checked OPENROUTER_API_KEY — the name this repo's own
      // docs (ENDPOINTS.md) and the `--free` path (index.ts) already tell
      // people to export, or now `under login openrouter` to save one
      // persistently. A user who set exactly that var and pointed
      // --base-url/a --pool entry at openrouter.ai directly got the literal
      // string "none" sent as the bearer token, silently. Only add it when
      // isOpenRouter is already true, so an unrelated custom endpoint can't
      // pick up an OpenRouter key it was never meant to see.
      apiKey:
        resolveApiKey(opts.apiKey) ?? (isOpenRouter ? process.env.OPENROUTER_API_KEY : undefined) ?? savedOpenRouterKey ?? "none",
      compat: LOCAL_COMPAT,
      ...(isOpenRouter
        ? {
            headers: {
              "HTTP-Referer": "https://permanent.sh",
              "X-OpenRouter-Title": "under",
              "X-OpenRouter-Categories": "cli-agent",
              ...(extra.sessionId ? { "X-Under-Session": extra.sessionId } : {}),
            },
          }
        : {}),
      models: localModelEntries(opts.model ? [
        { ...discovered.find((m) => m.id === bareModelId(opts.model!)), id: bareModelId(opts.model),
          contextWindow: contexts[bareModelId(opts.model)] },
      ] : [], contexts),
    };
    if (providers.custom.models.length === 0) {
      providers.custom.models = localModelEntries(discovered, contexts);
    }
    // Pre-register other currently-healthy --free candidates alongside the
    // chosen one, so a same-session fallback (index.ts's promptWithFreeFallback)
    // can call modelRuntime.getModel("custom", anotherId) and hand it straight
    // to session.setModel() on a 429 — without this, only the one originally
    // selected model is known to the runtime and a fallback would have nothing
    // to switch to.
    if (extra.extraFreeModels?.length) {
      const known = new Set(providers.custom.models.map((m) => m.id));
      for (const m of extra.extraFreeModels) {
        if (known.has(m.id)) {
          // Already registered — the CHOSEN free model arrives this way, via
          // the bare-string path above, which cannot carry the endpoint's own
          // generation cap. Raise its maxTokens here rather than skipping, or
          // the one model actually answering keeps the starved 8192 default
          // while its unused fallbacks get the real cap.
          if (m.maxCompletionTokens) {
            const entry = providers.custom.models.find((e) => e.id === m.id);
            if (entry) {
              entry.maxTokens = Math.max(
                entry.maxTokens ?? 0,
                servedMaxTokens(entry.contextWindow ?? UNKNOWN_CONTEXT, m.maxCompletionTokens),
              );
            }
          }
          continue;
        }
        known.add(m.id);
        providers.custom.models.push(
          ...localModelEntries([
            {
              id: m.id,
              contextWindow: m.contextWindow,
              ...(m.maxCompletionTokens ? { maxCompletionTokens: m.maxCompletionTokens } : {}),
            },
          ]),
        );
      }
    }
    liveProviders.push("custom");
  }

  // PER-PROCESS file, not the shared name. Each `under` writes only ITS model
  // into this config and then reads it back through ModelRuntime — with one
  // shared path, N concurrent processes (a pool spreading agents across two
  // models is the ordinary case) overwrite each other in the window between
  // write and read, and the loser dies with "model not found" for a model it
  // just registered. Live-caught: a 6-wide ox-alpha + minimax pool had every
  // minimax child intermittently failing exactly that way, and a standalone
  // repro run WHILE the pool was live produced the UNDER-36 one-token
  // signature from a torn read of the same file.
  const modelsPath = join(dir, `models-${process.pid}.json`);
  writeFileSync(modelsPath, JSON.stringify({ providers }, null, 2) + "\n", { mode: 0o600 });
  process.on("exit", () => {
    try {
      rmSync(modelsPath, { force: true });
    } catch {
      /* best effort — the stale sweep below catches what a SIGKILL leaves */
    }
  });
  // Keep the legacy shared name updated too: external readers (the hub's
  // key-override pass reads it by that exact name) depend on it, and under
  // itself no longer does — so the race on it stops mattering.
  try {
    writeFileSync(join(dir, "models.json"), JSON.stringify({ providers }, null, 2) + "\n", { mode: 0o600 });
  } catch {
    /* advisory copy only */
  }
  // Sweep per-pid files older than a day — mtime is the ONLY check; process
  // liveness is not consulted, so a genuinely >24h-old `under` process loses
  // its file to a newer process's sweep. Accepted: ModelRuntime reads the
  // file once at startup, so a live process never re-reads what was swept.
  try {
    for (const f of readdirSync(dir)) {
      const m = /^models-(\d+)\.json$/.exec(f);
      if (!m || Number(m[1]) === process.pid) continue;
      const p = join(dir, f);
      if (Date.now() - statSync(p).mtimeMs > 86_400_000) rmSync(p, { force: true });
    }
  } catch {
    /* housekeeping only */
  }
  const providerBaseUrls = Object.fromEntries(Object.entries(providers).map(([k, v]) => [k, v.baseUrl]));
  return { modelsPath, authPath: join(dir, "auth.json"), liveProviders, providerBaseUrls, promptProgressModels };
}

/**
 * Probe an endpoint before handing it to the agent loop, so an unreachable
 * server produces one actionable line instead of an opaque "Connection error."
 * after the first model call.
 *
 * Diagnoses the macOS case specifically: connections from node to a LAN address
 * fail with EHOSTUNREACH when the binary has not been granted Local Network
 * access, even though curl and ping from the same shell succeed.
 */
export async function checkEndpoint(baseUrl: string, attempts = 3): Promise<string | null> {
  // Retry with backoff before declaring an endpoint dead. Local servers are
  // routinely unavailable for a few seconds — swapping models, warming a cache,
  // or saturated by another run — and failing the whole task for a transient
  // blip is worse than waiting. Only the last failure is reported.
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const err = await probeOnce(baseUrl);
    if (!err) return null;
    if (attempt === attempts) return err;
    // 1s, 2s — short enough not to mask a genuinely dead endpoint.
    await new Promise((r) => setTimeout(r, 1000 * attempt));
  }
  return null;
}

async function probeOnce(baseUrl: string): Promise<string | null> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/models`, { signal: AbortSignal.timeout(5000) });
    return res.ok || res.status === 401 ? null : `endpoint ${baseUrl} returned HTTP ${res.status}`;
  } catch (err) {
    const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
    // Not every failure carries a code — a URL the fetch spec refuses outright
    // ("bad port") arrives with only a message, and dropping it left the user
    // with "cannot reach <url>" and nothing to act on.
    const code = cause?.code ?? cause?.message ?? "";
    let hint = "";
    if (code === "EHOSTUNREACH" || code === "ENETUNREACH") {
      const host = (() => {
        try {
          return new URL(baseUrl).hostname;
        } catch {
          return baseUrl;
        }
      })();
      const loopback = /^(localhost|127\.|\[?::1)/.test(host);
      hint = loopback
        ? ""
        : `\n  ${host} is on the local network. If curl reaches it but under cannot, macOS is blocking\n` +
          `  this binary: System Settings → Privacy & Security → Local Network → enable your terminal\n` +
          `  (or the Node binary). Loopback endpoints are exempt from that policy.`;
    } else if (code === "ECONNREFUSED") {
      hint = `\n  Nothing is listening there — start the server, or pass a different --base-url.`;
    }
    return `cannot reach ${baseUrl}${code ? ` (${code})` : ""}${hint}`;
  }
}

/**
 * Resolve "provider/model", bare model id, or provider preference to a
 * provider/model pair present in the generated models.json.
 */
export function pickModelSpec(
  opts: UnderOptions,
  liveProviders: string[],
  modelsByProvider: (p: string) => readonly { id: string }[],
): { provider: string; modelId: string } | { error: string } {
  // Only split on "/" when the prefix is actually a provider — model ids are
  // routinely namespaced (google/gemma-4-12b, mlx-community/qwen3-4b) and
  // splitting those blindly resolves to a provider that doesn't exist.
  if (opts.model?.includes("/")) {
    const [prefix, ...rest] = opts.model.split("/");
    if (KNOWN_PROVIDERS.includes(prefix!)) {
      return { provider: prefix!, modelId: rest.join("/") };
    }
  }

  // Local-first: a running local server wins by default, and the hosted gateway
  // is only the *fallback* for when nothing local is up. This is the privacy
  // promise the README makes — "your code stays yours" — made true: a bare run
  // does not send your prompt and code off the machine when you have a local
  // model to answer it.
  //
  // This deliberately re-reverses 245d492, which made the gateway the implicit
  // default because "a server is listening" says nothing about whether its
  // loaded model can do agentic work — a 1.2B on :1234 would hijack the run.
  // That concern is real but is answered by transparency, not by defaulting to
  // remote: the chosen provider/model is printed on every run (`under → …`), a
  // too-small context is refused before the first request (contextTooSmall), and
  // an implicit local pick carries a one-line "pass --provider danger for the
  // hosted fleet" hint (index.ts). So a weak local model is *visible and
  // redirectable*, which is a better failure than silently shipping code to a
  // remote endpoint the docs said it would not use.
  //
  // Local stays implicit only for a bare run; --provider/-m/--base-url/model-map
  // tiers still override. The gateway pick still prints an egress notice.
  // "danger" deliberately absent from the implicit ladder (GO-LIVE.md §2.1):
  // api.danger.plus is opt-in only now, via explicit --provider danger/-m
  // danger/... — never an automatic fallback, key or no key. liveProviders'
  // own gate above would already exclude it without a key; dropping it here
  // too means it stays excluded even for a user who DOES have one configured,
  // which is the deliberate, simpler rule: this package never phones a
  // shared remote gateway unless you asked for it by name.
  const preferred = opts.provider ? [opts.provider] : opts.baseUrl ? ["custom"] : ["lmstudio", "ollama"];

  for (const provider of preferred) {
    if (!liveProviders.includes(provider)) continue;
    const models = modelsByProvider(provider);
    if (models.length === 0) continue;
    if (opts.model) {
      const match = models.find((m) => m.id === opts.model);
      if (match) return { provider, modelId: match.id };
      continue;
    }
    return { provider, modelId: models[0]!.id };
  }

  return {
    error: opts.model
      ? `Model "${opts.model}" not found in providers: ${liveProviders.join(", ")}`
      : `No usable provider found (checked: ${preferred.join(", ")})`,
  };
}

/**
 * Whether `model` (bare, or provider-prefixed) matches something actually
 * being served right now — stricter than `pickModelSpec`'s prefix-strip,
 * which trusts a recognized provider prefix without checking it is live
 * (correct for an explicit `-m` naming the user's own intent; wrong for a
 * cached model-map value like `delegateModel` that can go stale the moment a
 * model is swapped or unloaded, with nothing to notice).
 *
 * A recognized prefix narrows the check to that one provider — naming
 * "custom/x" and finding no live "custom" provider is not license to guess
 * that "x" happens to be lmstudio's. An unprefixed or unrecognized-prefix
 * value (model ids are routinely namespaced: `google/gemma-4-12b`) is
 * checked against every live provider, the same breadth `pickModelSpec`'s
 * own fallback loop uses.
 */
export function resolveLiveModel(
  model: string,
  liveProviders: string[],
  modelsByProvider: (p: string) => readonly { id: string }[],
): { provider: string; modelId: string } | null {
  if (model.includes("/")) {
    const [prefix, ...rest] = model.split("/");
    if (KNOWN_PROVIDERS.includes(prefix!)) {
      const modelId = rest.join("/");
      return liveProviders.includes(prefix!) && modelsByProvider(prefix!).some((m) => m.id === modelId)
        ? { provider: prefix!, modelId }
        : null;
    }
  }
  for (const provider of liveProviders) {
    if (modelsByProvider(provider).some((m) => m.id === model)) return { provider, modelId: model };
  }
  return null;
}

/**
 * modelArgs for a fan_out child — the model-selection flags alone, since the
 * caller already forwards its own passthrough. Children need the same ROUTE
 * to a model as the parent, not just its name: live-reproduced, every fan_out
 * child failed "not found in providers" because this only ever built
 * `-m <model>`, never `--base-url`/`--api-key`, so a child told to use
 * provider "custom" had no way to reach it.
 *
 * Takes an already-resolved `{provider, modelId}` rather than a raw
 * delegateModel string — the caller runs it through `resolveLiveModel` first
 * (falling back to the parent's own, definitely-live model when a configured
 * delegateModel doesn't resolve to anything current), so this function has
 * exactly one job: attach the route a "custom" provider needs. The same path
 * now correctly handles a delegateModel that itself names a custom-provider
 * model, which a raw pass-through could never have gotten right without
 * guessing whether the override wanted the parent's endpoint or not.
 */
export function buildFanOutModelArgs(opts: {
  free: boolean;
  provider: string;
  modelId: string;
  baseUrl?: string;
  apiKey?: string;
}): string[] {
  if (opts.free) {
    // Let each child resolve its own free MODEL independently, exactly like
    // `under workflow`'s --free passthrough (same reasoning): a static
    // delegateModel defeats the point of --free (any currently healthy
    // zero-cost model), and each child gets its own graceful fallback-on-429
    // rather than inheriting one model with no fallback if it's since gone
    // unhealthy or hit its own per-model daily cap.
    //
    // The KEY is a different question from the model, and is forwarded: by
    // the time this runs, opts.apiKey is already resolved (explicit --api-key,
    // or the saved/env fallback) regardless of which path found it — so a
    // deliberately-chosen account (e.g. a paid one, used specifically because
    // ITS free-tier cap is far higher) is honored by every child instead of
    // each one silently re-resolving to whatever's saved/env-default, which
    // could be a completely different, unrelated account.
    return opts.apiKey ? ["--free", "--api-key", opts.apiKey] : ["--free"];
  }
  const args = ["-m", `${opts.provider}/${opts.modelId}`];
  if (opts.provider === "custom") {
    if (opts.baseUrl) args.push("--base-url", opts.baseUrl);
    if (opts.apiKey) args.push("--api-key", opts.apiKey);
  }
  return args;
}
