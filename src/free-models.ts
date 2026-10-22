/**
 * OpenRouter's free tier, tracked rather than assumed.
 *
 * OpenRouter hosts a rotating set of zero-cost models. As of 2026-08-06 there
 * are 13 that are both free AND tool-capable, which is the pair that matters —
 * an agent that cannot call tools is useless regardless of price. The set
 * changes: models appear, get promoted to paid, or quietly stop answering. So
 * this discovers them rather than hardcoding a list, and remembers which ones
 * actually worked.
 *
 * Three states, deliberately distinguished, because they need different
 * responses and all three look like "it didn't work" from the call site:
 *
 *   LISTED       OpenRouter advertises it as free + tool-capable
 *   RATE-LIMITED HTTP 429 — the model is fine, you are over quota. Back off,
 *                do NOT blacklist; free-tier limits reset.
 *   DEAD         404/400/5xx or a network failure — skip it for a while.
 *
 * The free tier is rate-limited per account, so a busy agent will hit 429 well
 * before it exhausts anything else. That makes rate-limit handling the load-
 * bearing part of this file, not an afterthought.
 *
 * A key is required even for zero-cost models — an unauthenticated request gets
 * 401 ("No cookie auth credentials found"), verified. Keys are free to create.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { underDir } from "./config.js";

export const OPENROUTER_BASE = "https://openrouter.ai/api/v1";

export interface FreeModel {
  id: string;
  contextLength: number;
  /** Does it advertise `tools` in supported_parameters? Non-negotiable for agent use. */
  tools: boolean;
  reasoning: boolean;
  /** Cap the endpoint enforces on generation, when it reports one. */
  maxCompletionTokens?: number;
  name?: string;
}

interface Cache {
  fetchedAt: number;
  models: FreeModel[];
  /** Per-model health, keyed by id. */
  health: Record<string, { until: number; reason: string; kind: "rate-limited" | "dead" }>;
  /**
   * A DIFFERENT kind of limit from per-model health: OpenRouter's free tier
   * also caps total free-model requests per ACCOUNT per day ("Rate limit
   * exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model
   * requests per day" — live-observed, verbatim). Live telemetry showed this
   * hit 87 times over 11 straight hours against ONE model before this
   * existed: every retry picked a "healthy" model per-model cooldown had no
   * opinion on, and every one of them hit the exact same account-wide wall,
   * because switching models cannot fix a limit that was never about the
   * model. Tracked separately so pickFreeModel() can refuse ALL free models
   * at once instead of learning it 429 by 429.
   */
  accountLimitUntil?: number;
  /**
   * Fingerprint of the API key `accountLimitUntil` was recorded against. This
   * cache is per-MACHINE, but a daily cap is per-KEY (an OpenRouter account,
   * not a device) — live-reproduced: swapping to a genuinely different,
   * unlimited key still got refused instantly, because the cached cap from
   * the OLD key carried over with no way to tell the two apart. Not a
   * security measure — just enough of the key to distinguish "same key" from
   * "different key", so a key swap gets a fresh attempt instead of inheriting
   * a limit that was never about it.
   */
  accountLimitKeyFingerprint?: string;
}

/** See the `accountLimitKeyFingerprint` doc comment — identity only, not secrecy. */
function keyFingerprint(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex").slice(0, 12);
}

// The catalogue moves on the order of days, not minutes; a stale list costs one
// failed request and self-corrects, while refetching on every invocation would
// add a network round trip to a path that is supposed to be free.
const CATALOGUE_TTL_MS = 6 * 60 * 60 * 1000;
// A 429 is transient by construction. Short enough to retry within a session.
const RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;
// A 403 ("only available on agentic harnesses") or 404 ("model not found") is a
// PERMANENT capability rejection: the model structurally cannot answer this
// request and will still fail identically in an hour, a day, a week. Treating
// it like a transient 5-minute cooldown meant the same dead model got picked
// again on every run — live-reproduced tonight with
// thinkingmachines/inkling-small:free and thinkingmachines/inkling:free, both
// 403'd on every attempt. A full day matches the catalogue TTL: by then the
// next fetch will already have a fresh list, and the dead model will either
// be gone or have recovered.
const HARD_REJECTED_COOLDOWN_MS = 24 * 60 * 60 * 1000;
// A model that errors structurally is probably gone until the catalogue refreshes.
const DEAD_COOLDOWN_MS = 60 * 60 * 1000;
// OpenRouter's own error text says "per-day" but not exactly when it resets;
// the honest, verifiable thing to do without that knowledge is wait for the
// next UTC day boundary, not guess a fixed duration that could be wrong in
// either direction.
function nextUtcMidnightMs(): number {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
}

function cachePath(): string {
  return join(underDir(), "free-models.json");
}

function readCache(): Cache {
  try {
    const c = JSON.parse(readFileSync(cachePath(), "utf8")) as Cache;
    return {
      fetchedAt: c.fetchedAt ?? 0,
      models: c.models ?? [],
      health: c.health ?? {},
      ...(c.accountLimitUntil ? { accountLimitUntil: c.accountLimitUntil } : {}),
      ...(c.accountLimitKeyFingerprint ? { accountLimitKeyFingerprint: c.accountLimitKeyFingerprint } : {}),
    };
  } catch {
    return { fetchedAt: 0, models: [], health: {} };
  }
}

function writeCache(c: Cache): void {
  try {
    writeFileSync(cachePath(), JSON.stringify(c, null, 2), { mode: 0o600 });
  } catch {
    /* best effort */
  }
}

/**
 * Ask OpenRouter what is free and tool-capable right now.
 *
 * Filters on BOTH pricing fields being zero: a model can be free to prompt and
 * charged on completion, and billing the user because we only checked one half
 * would be an unpleasant surprise. `supported_parameters=tools` is applied
 * server-side so the response is already the right shape.
 *
 * Listing needs no key. Using one does.
 */
export async function fetchFreeModels(timeoutMs = 15_000): Promise<FreeModel[]> {
  const res = await fetch(`${OPENROUTER_BASE}/models?supported_parameters=tools`, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "user-agent": "underclass/0.1.0-alpha.1" },
  });
  if (!res.ok) throw new Error(`OpenRouter /models returned HTTP ${res.status}`);
  const json = (await res.json()) as {
    data?: Array<{
      id: string;
      name?: string;
      context_length?: number;
      /** What the endpoint actually serves — differs from context_length. */
      top_provider?: { context_length?: number; max_completion_tokens?: number };
      pricing?: { prompt?: string; completion?: string };
      supported_parameters?: string[];
    }>;
  };
  return (json.data ?? [])
    .filter((m) => Number(m.pricing?.prompt ?? 1) === 0 && Number(m.pricing?.completion ?? 1) === 0)
    .map((m) => ({
      id: m.id,
      ...(m.name ? { name: m.name } : {}),
      // SERVED, not advertised. `context_length` on the filtered query is the
      // model's max across all providers — laguna reports 1,048,576 there while
      // the free endpoint it routes you to serves 262,144. Ranking or declaring
      // on the larger number promises context that does not exist.
      contextLength: m.top_provider?.context_length ?? m.context_length ?? 0,
      ...(m.top_provider?.max_completion_tokens
        ? { maxCompletionTokens: m.top_provider.max_completion_tokens }
        : {}),
      tools: (m.supported_parameters ?? []).includes("tools"),
      reasoning: (m.supported_parameters ?? []).includes("reasoning"),
    }))
    .filter((m) => m.tools)
    .sort((a, b) => b.contextLength - a.contextLength);
}

/** The catalogue, from cache when fresh. `force` refetches regardless. */
export async function freeModels(opts: { force?: boolean } = {}): Promise<{ models: FreeModel[]; fromCache: boolean }> {
  const cache = readCache();
  const fresh = Date.now() - cache.fetchedAt < CATALOGUE_TTL_MS;
  if (!opts.force && fresh && cache.models.length) return { models: cache.models, fromCache: true };
  try {
    const models = await fetchFreeModels();
    writeCache({ ...cache, fetchedAt: Date.now(), models });
    return { models, fromCache: false };
  } catch {
    // A failed refresh must not lose a usable list.
    return { models: cache.models, fromCache: true };
  }
}

/** Why this model is being skipped, or null if it is worth trying. */
export function modelHealth(id: string): { reason: string; kind: string } | null {
  const h = readCache().health[id];
  if (!h || Date.now() > h.until) return null;
  return { reason: h.reason, kind: h.kind };
}

/**
 * Whether the account-wide free-tier daily cap is currently in effect — a
 * DIFFERENT thing from any single model's health, see the Cache interface's
 * accountLimitUntil doc comment. Checked before per-model selection even
 * starts, since picking a "healthy" model does nothing when the limit was
 * never about the model.
 */
export function accountLimitActive(apiKey?: string): { reason: string; resetsAt: number } | null {
  const cache = readCache();
  const until = cache.accountLimitUntil;
  if (!until || Date.now() > until) return null;
  // Recorded against a specific key; a caller using a different one (or none
  // known) was never told anything about ITS quota, so the cached refusal
  // does not apply to it.
  if (apiKey && cache.accountLimitKeyFingerprint && keyFingerprint(apiKey) !== cache.accountLimitKeyFingerprint) {
    return null;
  }
  return { reason: "OpenRouter's free-tier daily request cap is exhausted for this account", resetsAt: until };
}

/**
 * A live user hit this twice tonight and both times found a bare UTC ISO
 * string unreadable — it says nothing about whether the reset is minutes or
 * most of a day away without doing the UTC-offset arithmetic yourself. Leads
 * with the relative duration (what you actually need to decide whether to
 * wait or come back later) and gives the local wall-clock time as a
 * cross-check, using the machine's own timezone rather than assuming UTC.
 */
export function formatResetTime(resetsAt: number): string {
  const ms = resetsAt - Date.now();
  if (ms <= 0) return "any moment now";
  const totalMinutes = Math.round(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const relative = hours > 0 ? `${hours}h${minutes ? ` ${minutes}m` : ""}` : `${minutes}m`;
  const local = new Date(resetsAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return `in ${relative} (${local} your local time)`;
}

/** Body text substring OpenRouter actually returns for the account-wide cap, live-observed verbatim (see the Cache interface's doc comment). Exported so callers that already have the raw error text can check without re-fetching. */
export function looksLikeAccountDailyLimit(errorText: string): boolean {
  return /free-models-per-day/i.test(errorText);
}

/**
 * A 403 ("only available on agentic harnesses") or 404 ("model not found") is a
 * permanent capability rejection: the model structurally cannot do this, and
 * waiting minutes or hours changes nothing. Distinct from a 429 (quota that
 * will reset) and from a network/5xx blip (worth a quick retry), so the cooldown
 * in `recordModelResult` differs accordingly — see HARD_REJECTED_COOLDOWN_MS.
 */
export function isHardRejection(status: number | "network"): boolean {
  return status === 403 || status === 404;
}

/**
 * The --free retry loop's hard cap on distinct substitutions per prompt.
 *
 * The bound is intentional and small: 2 substitutions on top of the initial
 * attempt means at most 3 distinct model ids are tried for one prompt.
 * Hammering a free-tier endpoint with more is the exact failure mode the
 * original "deliberately only once" rule was written to prevent; this only
 * relaxes the cap for the case (hard rejection) where retrying the SAME class
 * of failure against a different model is the only path that has any chance
 * of working.
 *
 * Exported so callers and tests can refer to the same constant without
 * hard-coding the number twice (and drifting the way the previous fix did).
 */
export const MAX_FREE_FALLBACK_SUBSTITUTIONS = 2;

/**
 * Whether the --free retry loop should make another substitution attempt after
 * the latest failure, given how many substitutions it has already done.
 *
 *   - hard rejection (403/404): up to MAX_FREE_FALLBACK_SUBSTITUTIONS in total.
 *     Different candidate has an independent chance — this is the bug fix.
 *   - transient (429, network, anything else): at most ONE substitution total
 *     (the original design: "don't hammer a rate-limited endpoint to find out
 *     when it recovers").
 *
 * Extracted so the loop's branching can be tested without standing up a
 * session / modelRuntime / stderr.
 */
export function shouldRetryFreeFallback(status: number | "network", substitutionsDone: number): boolean {
  if (substitutionsDone >= MAX_FREE_FALLBACK_SUBSTITUTIONS) return false;
  return isHardRejection(status) || substitutionsDone === 0;
}

/**
 * Pick the next free-model candidate that has not already been tried in this
 * prompt's retry loop. Filters out ids the caller already failed against (so
 * the loop never retries the same dead model), respects the per-model and
 * account-wide cooldowns via pickFreeModel.
 */
export function pickNextFreeFallback(
  models: FreeModel[],
  failedIds: string[],
  apiKey?: string,
): FreeModel | null {
  return pickFreeModel(
    models.filter((m) => !failedIds.includes(m.id)),
    [],
    apiKey,
  );
}

/**
 * Record what happened, so the next pick is better informed.
 *
 * The distinction that earns its keep: 429 is NOT a reason to stop believing in
 * a model. Free-tier quota resets, and blacklisting on quota would gradually
 * disqualify every model that works — the busiest and most useful first.
 *
 * 403/404 are the opposite of 429: a permanent capability rejection that
 * blacklisting DOES fit, because the model will refuse again the instant it's
 * asked. They get a much longer cooldown (HARD_REJECTED_COOLDOWN_MS) so a
 * dead model does not get re-picked one hour later — live-reproduced as the
 * reason an earlier fix attempt failed silently (the dead model's own
 * one-hour cooldown had expired by the next verification run, and the model
 * was picked and 403'd again).
 *
 * `errorText`, when given, is checked for the account-wide daily-cap pattern
 * BEFORE falling back to ordinary per-model 429 handling — the two need
 * different responses (see accountLimitActive's doc comment) and look
 * identical from the status code alone.
 *
 * `apiKey`, when given, is fingerprinted alongside the account-wide cap so a
 * later key swap isn't refused by a limit that was never about the new key —
 * see the Cache interface's accountLimitKeyFingerprint doc comment.
 */
export function recordModelResult(id: string, status: number | "network", errorText?: string, apiKey?: string): void {
  const cache = readCache();
  if (status !== "network" && status >= 200 && status < 300) {
    delete cache.health[id];
    writeCache(cache);
    return;
  }
  if (status === 429 && errorText && looksLikeAccountDailyLimit(errorText)) {
    cache.accountLimitUntil = nextUtcMidnightMs();
    if (apiKey) cache.accountLimitKeyFingerprint = keyFingerprint(apiKey);
    else delete cache.accountLimitKeyFingerprint;
    writeCache(cache);
    return;
  }
  const rateLimited = status === 429;
  const hardRejected = isHardRejection(status);
  cache.health[id] = {
    until:
      Date.now() +
      (rateLimited ? RATE_LIMIT_COOLDOWN_MS : hardRejected ? HARD_REJECTED_COOLDOWN_MS : DEAD_COOLDOWN_MS),
    reason: rateLimited
      ? "rate-limited (free-tier quota)"
      : hardRejected
        ? `hard-rejected (${status})`
        : `unavailable (${status})`,
    kind: rateLimited ? "rate-limited" : "dead",
  };
  for (const [k, v] of Object.entries(cache.health)) if (Date.now() > v.until + DEAD_COOLDOWN_MS) delete cache.health[k];
  writeCache(cache);
}

/**
 * Pick the best free model that is not currently in the doghouse.
 *
 * Ranked by context length, which is the only capability signal the API
 * actually exposes — it says nothing about active parameters, tool-call
 * reliability, or speed. `prefer` lets a caller pin a known-good id ahead of
 * that, which is what the model map is for once someone has measured one.
 */
export function pickFreeModel(models: FreeModel[], prefer: string[] = [], apiKey?: string): FreeModel | null {
  if (accountLimitActive(apiKey)) return null;
  const usable = models.filter((m) => m.tools && !modelHealth(m.id));
  if (!usable.length) return null;
  for (const id of prefer) {
    const hit = usable.find((m) => m.id === id);
    if (hit) return hit;
  }
  return usable[0] ?? null;
}

/** Human-readable status, for `under providers --free`. */
export function renderFreeModels(models: FreeModel[], hasKey: boolean): string {
  const lines: string[] = [];
  lines.push(`OpenRouter free + tool-capable models (${models.length})`);
  lines.push("");
  if (!models.length) {
    lines.push("  none listed right now — the free set rotates; try again later.");
    return lines.join("\n");
  }
  const w = Math.max(...models.map((m) => m.id.length));
  for (const m of models) {
    const h = modelHealth(m.id);
    const mark = h ? (h.kind === "rate-limited" ? "\x1b[33m⏳\x1b[0m" : "\x1b[31m✗\x1b[0m") : "\x1b[32m✓\x1b[0m";
    lines.push(
      `  ${mark} ${m.id.padEnd(w)}  ${String(m.contextLength).padStart(8)} ctx` +
        (m.reasoning ? "  reasoning" : "") +
        (h ? `  \x1b[2m— ${h.reason}\x1b[0m` : ""),
    );
  }
  lines.push("");
  if (!hasKey) {
    lines.push("  \x1b[33mNo OPENROUTER_API_KEY set — free models still require a key.\x1b[0m");
    lines.push("    1. create one at https://openrouter.ai/keys  (free, no card)");
    lines.push("    2. export OPENROUTER_API_KEY=sk-or-…");
    lines.push("    3. under --provider openrouter -m <id from above> \"your task\"");
  } else {
    lines.push("  Use one:  under --provider openrouter -m <id> \"your task\"");
  }
  lines.push("");
  lines.push("  \x1b[2mFree tier is rate-limited per account, so expect 429s under an agent's");
  lines.push("  request rate. A 429 is a cooldown here, not a blacklist — quota resets.\x1b[0m");
  return lines.join("\n");
}
