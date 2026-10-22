import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { underDir } from "./config.js";
import type { Tier } from "./model-map.js";
import type { RunEvidence } from "./run-evidence.js";

/**
 * Append-only record of what actually happened on each run.
 *
 * This is the raw material the model map is learned from: the map started as a
 * hand-written set of verdicts, which goes stale the moment the fleet changes.
 * Recording observations lets `under learn` report what happened. A finished
 * response is not verified task success; errors and no-tool replies alone do
 * not establish model quality, context limits or a prompting remedy.
 *
 * Local-only and prompt-truncated: this file never leaves the machine, and a
 * full prompt log would be both a privacy problem and useless noise.
 */
export interface RunRecord {
  ts: string;
  provider: string;
  model: string;
  tier?: Tier;
  /** First line of the task, truncated — enough to spot a pattern, not a transcript. */
  promptHead: string;
  promptLength: number;
  tokensIn: number;
  tokensOut: number;
  tokensCacheRead?: number;
  tokensCacheWrite?: number;
  tokenAccounting?: "all-input-including-cache";
  durationMs: number;
  toolCalls: number;
  /** Distinct tool names used, for spotting models that never call tools at all. */
  tools: string[];
  outcome: "ok" | "error" | "aborted";
  /** Absent on legacy records; never reconstruct missing facts from outcome. */
  evidence?: RunEvidence;
  errorMessage?: string;
  /**
   * Opaque tag from `UNDER_RUN_TAG`, for attributing records to one experiment.
   *
   * Every `under` process appends to one shared file, so "records added between
   * t0 and t1" is NOT a reliable way to cost a run — any other agent on the
   * machine lands in the same window. That is not hypothetical: it silently
   * tripled a measured arm in bench/fanout-cost.mjs and produced a headline
   * conclusion that was wrong until the timestamps were read.
   */
  tag?: string;
  /**
   * The pi session file this run wrote, under ~/.underclass/sessions.
   *
   * The join key between the outcome log and the trace corpus. Full traces —
   * every message and tool call — are the raw material for training a model on
   * this agent's behaviour, and without this field you have both halves and no
   * way to ask for "traces from runs that succeeded".
   */
  sessionId?: string;
}

export function telemetryPath(): string {
  return join(underDir(), "runs.jsonl");
}

/** Append one record. Never throws: telemetry must not break a working run. */
export function recordRun(rec: RunRecord): void {
  if (process.env.UNDER_NO_TELEMETRY) return;
  try {
    appendFileSync(telemetryPath(), JSON.stringify(rec) + "\n", { mode: 0o600 });
  } catch {
    /* telemetry is best-effort */
  }
}

export function readRuns(limit = 5000): RunRecord[] {
  const path = telemetryPath();
  if (!existsSync(path)) return [];
  try {
    const lines = readFileSync(path, "utf8").trim().split("\n").filter(Boolean);
    return lines
      .slice(-limit)
      .map((l) => {
        try {
          return JSON.parse(l) as RunRecord;
        } catch {
          return null;
        }
      })
      .filter((r): r is RunRecord => r !== null);
  } catch {
    return [];
  }
}

/** Collects per-run tool usage and timing from session events. */
export class RunCollector {
  private startedAt = Date.now();
  private counts = new Map<string, number>();

  onEvent(event: { type?: string; toolName?: string }): void {
    if (event?.type === "tool_execution_start" && event.toolName) {
      this.counts.set(event.toolName, (this.counts.get(event.toolName) ?? 0) + 1);
    }
  }

  /**
   * Call before each turn, not just once at session construction. Without
   * this, every field here silently reports "since the session opened," not
   * "this turn": durationMs keeps growing across an entire REPL session,
   * toolCalls keeps accumulating — and detectSilentNoOp's `toolCalls > 0`
   * check, fed straight from this, means one tool call on turn 1 permanently
   * disarms the guard for every later turn in the same session, the exact
   * bug class UNDER-37 already burned this project once on record.jsonl
   * live-reproduced: a 3.58-hour session reported durationMs:12,878,212 on
   * its 25th record, not that record's own turn time.
   */
  resetForTurn(): void {
    this.startedAt = Date.now();
    this.counts.clear();
  }

  get durationMs(): number {
    return Date.now() - this.startedAt;
  }
  get toolCalls(): number {
    let n = 0;
    for (const c of this.counts.values()) n += c;
    return n;
  }
  get tools(): string[] {
    return [...this.counts.keys()].sort();
  }
}
