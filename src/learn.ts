import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { underDir } from "./config.js";
import { readRuns, type RunRecord } from "./telemetry.js";
import type { ModelMap, ModelMapEntry, ModelRunObservations } from "./model-map.js";
import { COMPLETIONS, type RunEvidence } from "./run-evidence.js";

/**
 * Summarize recorded observations without inventing causal routing verdicts.
 * A no-tool reply may be correct, an abort may be the user's choice, and input
 * tokens are accumulated across requests. None establishes a model's quality,
 * context capacity, or need for stronger prompting. Keep manual judgments intact.
 */
export interface Proposal {
  key: string;
  change: Partial<ModelMapEntry>;
  reason: string;
  /** How many runs back this proposal. */
  support: number;
}

const MIN_SUPPORT = 3;

function validRun(r: RunRecord): boolean {
  return !!r && typeof r.provider === "string" && typeof r.model === "string"
    && ["ok", "error", "aborted"].includes(r.outcome)
    && Number.isSafeInteger(r.toolCalls) && r.toolCalls >= 0;
}

function evidence(r: RunRecord): RunEvidence | undefined {
  const e = r.evidence;
  return e?.version === 1 && COMPLETIONS.includes(e.completion)
    && Array.isArray(e.enabledToolsAtEnd) && e.enabledToolsAtEnd.every(t => typeof t === "string")
    ? e : undefined;
}

function groupBy<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = out.get(k);
    if (list) list.push(item);
    else out.set(k, [item]);
  }
  return out;
}

export function analyze(runs: RunRecord[]): Proposal[] {
  const proposals: Proposal[] = [];
  const byModel = groupBy(runs.filter(validRun), (r) => `${r.provider}/${r.model}`);

  for (const [key, rs] of byModel) {
    if (rs.length < MIN_SUPPORT) continue;

    const observations: ModelRunObservations = {
      version: 1,
      attribution: "final-selected-model",
      runs: rs.length,
      recordedOutcomes: { ok: 0, error: 0, aborted: 0 },
      turnsWithToolCalls: 0,
      turnsWithoutToolCalls: 0,
      evidenceRuns: 0,
      completions: { "response-finished": 0, interrupted: 0, truncated: 0, failed: 0, unknown: 0 },
      enabledToolSetsAtEnd: [],
      finalEndpoints: [],
      unknownFinalEndpointRuns: 0,
    };
    const toolSets = new Map<string, number>();
    const endpoints = new Map<string, number>();
    for (const r of rs) {
      observations.recordedOutcomes[r.outcome]++;
      if (r.toolCalls > 0) observations.turnsWithToolCalls++;
      else observations.turnsWithoutToolCalls++;
      const e = evidence(r);
      observations.completions[e?.completion ?? "unknown"]++;
      if (e) {
        observations.evidenceRuns++;
        const toolSet = JSON.stringify([...new Set(e.enabledToolsAtEnd)].sort());
        toolSets.set(toolSet, (toolSets.get(toolSet) ?? 0) + 1);
        const peak = e.maxObservedRequestInputTokens;
        if (e.messageScope === "visible-turn" && typeof peak === "number" && Number.isSafeInteger(peak) && peak > 0) {
          observations.maxObservedRequestInputTokens = Math.max(observations.maxObservedRequestInputTokens ?? 0, peak);
        }
      }
      if (e?.finalEndpointFingerprint && /^sha256:[a-f0-9]{64}$/.test(e.finalEndpointFingerprint)) {
        endpoints.set(e.finalEndpointFingerprint, (endpoints.get(e.finalEndpointFingerprint) ?? 0) + 1);
      } else observations.unknownFinalEndpointRuns++;
    }
    observations.enabledToolSetsAtEnd = [...toolSets].sort(([a], [b]) => a.localeCompare(b))
      .map(([tools, count]) => ({ tools: JSON.parse(tools), runs: count }));
    observations.finalEndpoints = [...endpoints].sort(([a], [b]) => a.localeCompare(b))
      .map(([fingerprint, count]) => ({ fingerprint, runs: count }));
    proposals.push({
      key,
      change: { observations },
      reason: `${rs.length} recorded turns; ${observations.evidenceRuns} with completion/tool evidence. ` +
        "Final-model grouping may include fallback attempts. No verified task-success or capability verdict.",
      support: rs.length,
    });
  }

  return proposals;
}

/** Report tier observations, not an unsupported diagnosis of model size. */
export function analyzeRouting(runs: RunRecord[]): string[] {
  const notes: string[] = [];
  const byTier = groupBy(
    runs.filter((r) => validRun(r) && r.tier),
    (r) => r.tier!,
  );
  for (const [tier, rs] of byTier) {
    if (rs.length < MIN_SUPPORT) continue;
    const failed = rs.filter((r) => r.outcome === "error").length;
    const aborted = rs.filter((r) => r.outcome === "aborted").length;
    const unknown = rs.filter((r) => !evidence(r)).length;
    notes.push(`tier '${tier}': ${rs.length} recorded turns, ${failed} errors, ${aborted} aborts, ` +
      `${unknown} without completion/tool evidence. These counts do not establish model size or task success.`);
  }
  return notes;
}

function mapPath(): string {
  return join(underDir(), "model-map.json");
}

export function applyProposals(proposals: Proposal[]): number {
  if (!proposals.length) return 0;
  const path = mapPath();
  const map: ModelMap = existsSync(path)
    ? (JSON.parse(readFileSync(path, "utf8")) as ModelMap)
    : { models: {} };
  map.models ??= {};

  let applied = 0;
  for (const p of proposals) {
    const existing: ModelMapEntry = map.models[p.key] ?? {};
    const merged: ModelMapEntry = { ...existing, ...p.change };
    if (p.change.traits) {
      merged.traits = [...new Set([...(existing.traits ?? []), ...p.change.traits])];
    }
    // A refreshed observation snapshot must not repeatedly append to manual notes.
    if (Object.keys(p.change).some(key => key !== "observations")) {
      const stamp = `learned ${new Date().toISOString().slice(0, 10)}: ${p.reason}`;
      merged.notes = existing.notes ? `${existing.notes}; ${stamp}` : stamp;
    }
    if (JSON.stringify(existing) === JSON.stringify(merged)) continue;
    map.models[p.key] = merged;
    applied++;
  }
  if (applied) writeFileSync(path, JSON.stringify(map, null, 2) + "\n", { mode: 0o600 });
  return applied;
}

export function runLearn(apply: boolean): number {
  const runs = readRuns();
  if (runs.length === 0) {
    console.log("No recorded runs yet — use under normally and the map will have evidence to learn from.");
    return 0;
  }
  const proposals = analyze(runs);
  const routing = analyzeRouting(runs);

  console.log(`Analyzed ${runs.length} run(s).\n`);
  if (proposals.length === 0) {
    console.log("No model-map changes proposed.");
  } else {
    for (const p of proposals) {
      console.log(`  ${p.key}`);
      console.log(`    ${JSON.stringify(p.change)}`);
      console.log(`    why: ${p.reason} (${p.support} runs)`);
    }
  }
  if (routing.length) {
    console.log("\nRouting notes:");
    for (const n of routing) console.log(`  - ${n}`);
  }

  if (!apply) {
    if (proposals.length) console.log(`\nRe-run with --apply to write these to ${mapPath()}`);
    return 0;
  }
  const n = applyProposals(proposals);
  console.log(`\nApplied ${n} change(s) to ${mapPath()}`);
  return 0;
}
