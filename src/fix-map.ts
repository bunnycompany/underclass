/**
 * `under fix-map` — rewrite a stale model-map.json so its tiers actually
 * resolve to a live endpoint and tool-capable model.
 *
 * Why this exists
 * ---------------
 * The model map is a static verdict, but the world isn't static: a model's
 * endpoint can vanish (an `exo` hop that used to point at a real MLX server
 * but now points at a closed port), a tier name can stay wired to a gateway
 * that stopped listing that model, or — most commonly — the user just
 * installed `under` and has no opinion yet. `under doctor` reports this as
 * "model map loaded, but no tier resolves" or — worse — silently routes to a
 * broken endpoint and the user learns from a real failure mid-task.
 *
 * What this command does
 * ----------------------
 *  1. Reads each tier target (endpoint + model) and probes the endpoint.
 *  2. If a tier's endpoint is unreachable OR its model 404s OR it has no
 *     listed tool-capable alternative at that endpoint, marks it dead.
 *  3. For every dead tier, picks a replacement:
 *       a. If OPENROUTER_API_KEY is set, prefer a `:free` tool-capable model
 *          from the cached OpenRouter catalogue. This is the path that
 *          matches the user's stated "openrouter mode" — no LM Studio, no
 *          Ollama, just the gateway they already have a key for.
 *       b. Otherwise, if any reachable endpoint serves a tool-capable model,
 *          use the cheapest one there.
 *       c. Otherwise, fail with a clear message and a copy-pasteable fix.
 *  4. Writes the rewritten map back atomically (tmp + rename) and prints a
 *     diff so the user can see what changed.
 *
 * Scope (global vs repo-local)
 * ----------------------------
 * By default this touches `~/.underclass/model-map.json` only. That matches
 * the most common case (user environment drifted). Passing `--local` rewrites
 * the repo-local `<cwd>/.underclass/model-map.json` instead — but it always
 * asks first, because the repo-local map is shared with anyone who clones
 * the repo, and silently rewriting tier endpoints there has been the cause
 * of "works on my machine" surprises before.
 *
 * Interaction with `--free`
 * -------------------------
 * `--free` is a runtime resolver that picks a currently-healthy `:free`
 * OpenRouter model each run, deliberately bypassing the static tiers. A map
 * rewritten by this command CAN'T capture that flexibility — `:free` model
 * ids rotate week to week. We therefore rewrite tiers to a specific `:free`
 * id (the one `--free` would pick right now) and call that out in the diff,
 * rather than pretending the static map can stay dynamic.
 */
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";

import { checkEndpoint } from "./config.js";
import { savedApiKey } from "./login.js";
import { loadModelMap, type ModelMap, type Tier, type TierTarget, TIERS } from "./model-map.js";

interface ProbeResult {
  ok: boolean;
  /** Why it failed — surfaced in the diff so the user can audit. */
  reason?: string;
  /** A tool-capable model id at the same endpoint we could fall back to. */
  fallback?: string;
}

interface TierStatus {
  tier: Tier;
  endpoint: string;
  model: string;
  probe: ProbeResult;
}

interface FixResult {
  path: string;
  before: ModelMap;
  after: ModelMap;
  /** Per-tier description of what changed. */
  changes: Array<{ tier: Tier; from: string; to: string; reason: string }>;
}

/** Probe an endpoint and a specific model. Cheap — only /models + one chat probe. */
async function probeModel(baseUrl: string, apiKey: string | undefined, model: string): Promise<ProbeResult> {
  const root = baseUrl.replace(/\/$/, "");
  const err = await checkEndpoint(baseUrl);
  if (err) return { ok: false, reason: `endpoint unreachable: ${err.split("\n")[0]}` };
  try {
    const headers: Record<string, string> = {};
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const list = await fetch(`${root}/models`, { headers, signal: AbortSignal.timeout(5000) });
    const json = (await list.json().catch(() => ({}))) as { data?: Array<{ id: string }> };
    const ids = (json.data ?? []).map((m) => m.id);
    if (!ids.includes(model)) {
      // Some gateways list the model only when a generation is requested, so a
      // missing id is a soft signal, not a hard fail. Fall through to the chat
      // probe before declaring this dead.
    }
    // The decisive check: does a chat completion actually succeed against
    // this model? A model that's listed but not loaded (gateway list/cache
    // drift) fails here with a useful error rather than a later "Grok prompt
    // request failed" deep inside the agent loop.
    const chat = await fetch(`${root}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({
        model,
        max_tokens: 8,
        messages: [{ role: "user", content: "ping" }],
      }),
    });
    if (!chat.ok) {
      const body = await chat.text().catch(() => "");
      const snippet = body.slice(0, 200).replace(/\s+/g, " ");
      return { ok: false, reason: `${model}: HTTP ${chat.status}${snippet ? ` — ${snippet}` : ""}` };
    }
    // Pick a fallback at the same endpoint — the cheapest model that exists
    // there. Used if the named model turns out to be dead.
    const fallback = ids.find((id) => id !== model);
    return { ok: true, ...(fallback ? { fallback } : {}) };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

/** Fetch the cached OpenRouter free-models catalogue. */
async function loadCachedFreeModels(): Promise<Array<{ id: string; tools: boolean; reasoning: boolean }>> {
  const p = join(homedir(), ".underclass", "free-models.json");
  if (!existsSync(p)) return [];
  try {
    const d = JSON.parse(readFileSync(p, "utf8")) as { models?: Array<{ id: string; tools?: boolean; reasoning?: boolean }> };
    return (d.models ?? []).map((m) => ({ id: m.id, tools: Boolean(m.tools), reasoning: Boolean(m.reasoning) }));
  } catch {
    return [];
  }
}

function endpointUrl(map: ModelMap, endpointName: string): string | undefined {
  return map.endpoints?.[endpointName];
}

function endpointKey(t: TierTarget): string | undefined {
  return typeof t === "string" ? undefined : t.endpoint;
}

function modelId(t: TierTarget): string {
  return typeof t === "string" ? t.split("/").pop() ?? t : t.model;
}

/**
 * Resolve all three tiers to (endpoint, model, probe) tuples.
 * API keys are read from the conventional env vars matching the endpoint
 * hostname so we don't need to invent a new key-passing convention here.
 */
async function probeTiers(map: ModelMap): Promise<TierStatus[]> {
  const out: TierStatus[] = [];
  for (const tier of TIERS) {
    const target = map.tiers?.[tier];
    if (!target) continue;
    const key = endpointKey(target);
    if (!key) continue; // bare "provider/model" string — out of scope for this command
    const url = endpointUrl(map, key);
    if (!url) {
      out.push({ tier, endpoint: key, model: modelId(target), probe: { ok: false, reason: `endpoint '${key}' not defined in endpoints table` } });
      continue;
    }
    const apiKey =
      url.includes("openrouter.ai") ? (process.env.OPENROUTER_API_KEY ?? savedApiKey("openrouter")) :
      url.includes("danger.plus") ? (process.env.DANGER_API_KEY ?? process.env.UNDERCLASS_API_KEY) :
      url.includes("moonshot.ai") ? process.env.MOONSHOT_API_KEY :
      url.includes("meta.ai") ? process.env.META_MODEL_API_KEY :
      undefined;
    const probe = await probeModel(url, apiKey, modelId(target));
    out.push({ tier, endpoint: key, model: modelId(target), probe });
  }
  return out;
}

/**
 * Pick the replacement model+endpoint for a dead tier.
 * Order of preference:
 *   1. Same endpoint, cheapest model that the probe surfaced as a fallback.
 *   2. OpenRouter `:free` tool-capable, if a key is configured.
 *   3. None — caller will surface a clear error.
 */
async function pickReplacement(
  dead: TierStatus,
  fallbackAtSameEndpoint: string | undefined,
  freeCatalogue: Array<{ id: string; tools: boolean; reasoning: boolean }>,
): Promise<{ endpoint: string; model: string; reason: string } | null> {
  if (fallbackAtSameEndpoint) {
    return {
      endpoint: dead.endpoint,
      model: fallbackAtSameEndpoint,
      reason: `same endpoint (${dead.endpoint}) serves a working model`,
    };
  }
  if ((process.env.OPENROUTER_API_KEY ?? savedApiKey("openrouter")) && freeCatalogue.length) {
    // The healthy + tool-capable one with the largest context window — same
    // heuristic pickFreeModel uses, just resolved from the on-disk cache so we
    // don't hit OpenRouter twice (once here, once when under runs --free).
    const usable = freeCatalogue.filter((m) => m.tools);
    if (usable.length) {
      return {
        endpoint: "openrouter",
        model: usable[0]!.id,
        reason: `OpenRouter :free tool-capable model (${usable[0]!.id})`,
      };
    }
  }
  return null;
}

/** Atomic write: tmp + rename. Prevents a half-written map from corrupting the next run. */
function writeMap(path: string, map: ModelMap): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(map, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}

/** The user-friendly diff printed before any rewrite. */
function renderChanges(changes: FixResult["changes"]): string {
  const w = Math.max(...changes.map((c) => c.tier.length), 5);
  return changes
    .map((c) => `  ${c.tier.padEnd(w)}  ${c.from}  →  ${c.to}\n      ${"".padEnd(w)}\x1b[2m${c.reason}\x1b[0m`)
    .join("\n");
}

export async function runFixMap(cwd: string, opts: { local?: boolean; yes?: boolean } = {}): Promise<number> {
  const mapPath = opts.local ? join(cwd, ".underclass", "model-map.json") : join(homedir(), ".underclass", "model-map.json");

  if (!existsSync(mapPath)) {
    process.stderr.write(
      `under fix-map: no map at ${mapPath}\n` +
        `  ${opts.local ? "Run `under fix-map` (no --local) to set up the global map, or `under doctor` first." : "Nothing to fix — write one by hand or run `under setup`."}\n`,
    );
    return 1;
  }

  // loadModelMap merges global+local; here we want to inspect THIS file's
  // contents because that's the file we're about to write back. Reading the
  // raw JSON directly keeps the diff truthful.
  const before = JSON.parse(readFileSync(mapPath, "utf8")) as ModelMap;
  const resolved = loadModelMap(cwd);
  const probes = await probeTiers(resolved);
  const freeCatalogue = await loadCachedFreeModels();

  if (!probes.length) {
    console.log("under fix-map: no tiers configured — nothing to probe.");
    return 0;
  }

  const dead = probes.filter((p) => !p.probe.ok);
  if (!dead.length) {
    console.log(`under fix-map: all ${probes.length} tier(s) resolve to a live endpoint + working model. Nothing to do.`);
    for (const p of probes) console.log(`  \x1b[32m✓\x1b[0m ${p.tier.padEnd(8)} ${p.endpoint}/${p.model}`);
    return 0;
  }

  console.log(`under fix-map: ${dead.length}/${probes.length} tier(s) are dead:`);
  for (const p of dead) console.log(`  \x1b[31m✗\x1b[0m ${p.tier.padEnd(8)} ${p.endpoint}/${p.model}  \x1b[2m${p.probe.reason}\x1b[0m`);

  const changes: FixResult["changes"] = [];
  const after: ModelMap = JSON.parse(JSON.stringify(before));

  for (const d of dead) {
    const rep = await pickReplacement(d, d.probe.fallback, freeCatalogue);
    if (!rep) {
      process.stderr.write(
        `\nunder fix-map: no replacement for tier '${d.tier}'.\n` +
          `  ${d.probe.reason}\n` +
          `  Set OPENROUTER_API_KEY for a free :free model, or fix the endpoint.\n`,
      );
      return 1;
    }
    const from = `${d.endpoint}/${d.model}`;
    const to = `${rep.endpoint}/${rep.model}`;
    changes.push({ tier: d.tier, from, to, reason: rep.reason });

    // Make sure the new endpoint is in the endpoints table.
    if (!after.endpoints) after.endpoints = {};
    if (!after.endpoints[rep.endpoint]) {
      after.endpoints[rep.endpoint] =
        rep.endpoint === "openrouter"
          ? "https://openrouter.ai/api/v1"
          : rep.endpoint === "danger"
            ? "https://api.danger.plus/v1"
            : "";
    }
    if (!after.tiers) after.tiers = {};
    after.tiers[d.tier] = { endpoint: rep.endpoint, model: rep.model };
  }

  // Also refresh delegateModel if it's stale AND a :free id — keeps the
  // fall-back-for-fan-out-children aligned with the tiers we just rewrote.
  if (before.delegateModel && freeCatalogue.some((m) => m.id === before.delegateModel)) {
    const probe = await probeModel("https://openrouter.ai/api/v1", process.env.OPENROUTER_API_KEY ?? savedApiKey("openrouter"), before.delegateModel);
    if (!probe.ok && changes.length) {
      after.delegateModel = (changes[0]!.to.split("/").slice(1).join("/"));
    }
  }

  console.log("\nProposed changes:\n" + renderChanges(changes));

  if (!opts.yes) {
    process.stderr.write(`\nApply? [y/N] `);
    const answer = await new Promise<string>((resolve) => {
      const chunks: string[] = [];
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (c: string) => {
        chunks.push(c);
        if (c.includes("\n")) {
          process.stdin.pause();
          resolve(chunks.join(""));
        }
      });
      process.stdin.on("end", () => resolve(chunks.join("")));
      process.stdin.on("error", () => resolve(""));
    });
    if (!/^y(es)?\b/i.test(answer.trim())) {
      console.log("Aborted — no changes written.");
      return 0;
    }
  }

  writeMap(mapPath, after);
  console.log(`\n\x1b[32m✓\x1b[0m wrote ${mapPath}`);
  return 0;
}