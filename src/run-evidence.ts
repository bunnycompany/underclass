import { createHash } from "node:crypto";
import { totalInputTokens } from "./usage.js";

export const COMPLETIONS = ["response-finished", "interrupted", "truncated", "failed", "unknown"] as const;
export type Completion = typeof COMPLETIONS[number];

/** Observations, not a task-success label or a model capability certification. */
export interface RunEvidence {
  version: 1;
  completion: Completion;
  /** Snapshot at turn end; tools may have changed during the turn. */
  enabledToolsAtEnd: string[];
  /** Final selected route only, not attribution of all usage in a fallback turn. */
  finalEndpointFingerprint?: string;
  messageScope: "visible-turn" | "history-boundary-unknown";
  /** All assistant models actually observed in the visible turn, including retries. */
  observedAssistantModels: string[];
  /** Peak reported input for one visible request, NOT the served context limit. */
  maxObservedRequestInputTokens?: number;
}

/** Never persist endpoint credentials, paths, queries or fragments in plaintext.
 * This is a local grouping key, not anonymization against guessing known URLs. */
export function endpointFingerprint(baseUrl?: string): string | undefined {
  if (!baseUrl) return undefined;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    const canonical = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
    return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
  } catch {
    return undefined;
  }
}

export function collectRunEvidence(input: {
  enabledTools: readonly string[];
  baseUrl?: string;
  messages: readonly any[];
  sinceIndex: number;
  /** Reference captured before prompting, to detect automatic compaction too. */
  previousMessageAtStart?: unknown;
  recoveryBranched: boolean;
  interrupted: boolean;
  truncated: boolean;
  outcome: "ok" | "error" | "aborted";
}): RunEvidence {
  // Compaction/recovery can invalidate the old message index. Don't substitute
  // session-wide usage or guess which branch's messages belong to this turn.
  const boundaryUnknown = input.recoveryBranched
    || (input.sinceIndex > 0 && input.messages[input.sinceIndex - 1] !== input.previousMessageAtStart);
  const messages = boundaryUnknown ? [] : input.messages.slice(input.sinceIndex);
  const assistants = messages.filter(m => m.role === "assistant");
  const last = messages.at(-1);
  const completion: Completion = input.interrupted || input.outcome === "aborted" ? "interrupted"
    : input.truncated ? "truncated"
    : input.outcome === "error" ? "failed"
    : last?.role === "assistant" && last.stopReason === "stop" ? "response-finished" : "unknown";
  const peak = assistants.reduce((max, m) => Math.max(max, totalInputTokens(m.usage)), 0);
  const fingerprint = endpointFingerprint(input.baseUrl);
  return {
    version: 1,
    completion,
    enabledToolsAtEnd: [...new Set(input.enabledTools)].sort(),
    ...(fingerprint ? { finalEndpointFingerprint: fingerprint } : {}),
    messageScope: boundaryUnknown ? "history-boundary-unknown" : "visible-turn",
    observedAssistantModels: [...new Set(assistants
      .filter(m => typeof m.provider === "string" && typeof m.model === "string")
      .map(m => `${m.provider}/${m.model}`))].sort(),
    ...(peak > 0 ? { maxObservedRequestInputTokens: peak } : {}),
  };
}
