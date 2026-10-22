import { EventEmitter } from "node:events";
import { writeSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { totalInputTokens } from "./usage.js";
import { randomUUID } from "node:crypto";

export interface ArtifactLink { name: string; url: string }
export type ActivityPhase = "starting" | "waiting" | "prefilling" | "thinking" | "preparing" | "writing" | "tool" | "retrying" | "compacting";
export interface Activity {
  id: string;
  label: string;
  task: string;
  started: number;
  ended?: number;
  status: "running" | "done" | "failed" | "cancelled";
  /** Transport completion is not proof the user's task was accomplished. */
  completion?: "reply-only" | "response-complete";
  tokens: number;
  estimated: boolean;
  shells: number;
  /** Completed units (tool calls, or finished fan-out tasks). */
  step: number;
  /** Known total. Absent means we will not invent a fraction. */
  stepTotal?: number;
  tail: string;
  artifacts: ArtifactLink[];
  phase: ActivityPhase;
  phaseStarted: number;
  lastProgress: number;
}

/** Display data is never interpreted as terminal control sequences. */
export function plain(value: string): string {
  return stripVTControlCharacters(value).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
}

export function artifactLink(value: unknown, name?: unknown): ArtifactLink | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !(url.hostname === "spell.host" || url.hostname.endsWith(".spell.host"))) return null;
    // Query strings can contain credentials; a public artifact is its canonical path.
    url.search = "";
    url.hash = "";
    return { url: url.href, name: plain(typeof name === "string" ? name :
      url.hostname === "spell.host" ? url.pathname.split("/").filter(Boolean).at(-1) || "spell.host" :
        url.hostname.slice(0, -".spell.host".length)).slice(0, 100) };
  } catch { return null; }
}

export class ActivityStore extends EventEmitter {
  readonly entries = new Map<string, Activity>();
  private cancellations = new Map<string, () => void>();

  start(id: string, label: string, task: string, cancel?: () => void): void {
    this.entries.set(id, { id, label: plain(label), task: plain(task).slice(0, 300), started: Date.now(),
      status: "running", phase: "starting", phaseStarted: Date.now(), lastProgress: Date.now(),
      tokens: 0, estimated: false, shells: 0, step: 0, tail: "", artifacts: [] });
    if (cancel) this.cancellations.set(id, cancel);
    // Bound history while preserving every live task.
    for (const [key, row] of this.entries) {
      if (this.entries.size <= 100) break;
      if (key !== "main" && row.status !== "running") this.entries.delete(key);
    }
    this.emit("change");
  }

  update(id: string, patch: Partial<Activity>): void {
    const row = this.entries.get(id);
    if (!row) return;
    if (patch.phase && ["starting", "waiting", "prefilling", "thinking", "preparing", "writing", "tool", "retrying", "compacting"].includes(patch.phase) && patch.phase !== row.phase) {
      row.phase = patch.phase;
      row.phaseStarted = Date.now();
    }
    if (Number.isFinite(patch.lastProgress)) row.lastProgress = Math.min(Date.now(), patch.lastProgress!);
    if (typeof patch.task === "string") row.task = plain(patch.task).slice(0, 300);
    if (typeof patch.tail === "string") row.tail = plain(patch.tail).slice(-240);
    if (Number.isFinite(patch.tokens) && patch.tokens! >= 0) row.tokens = Math.floor(patch.tokens!);
    if (typeof patch.estimated === "boolean") row.estimated = patch.estimated;
    if (patch.completion === "reply-only" || patch.completion === "response-complete") row.completion = patch.completion;
    if (Number.isFinite(patch.shells) && patch.shells! >= 0) row.shells = Math.min(1000, Math.floor(patch.shells!));
    if (Number.isFinite(patch.step) && patch.step! >= 0) row.step = Math.min(100000, Math.floor(patch.step!));
    if (patch.stepTotal === undefined) { /* leave */ }
    else if (Number.isFinite(patch.stepTotal) && patch.stepTotal! > 0) row.stepTotal = Math.min(100000, Math.floor(patch.stepTotal!));
    else delete row.stepTotal;
    if (Array.isArray(patch.artifacts)) for (const item of patch.artifacts.slice(0, 30)) {
      const link = artifactLink(item?.url, item?.name);
      if (link && !row.artifacts.some((a) => a.url === link.url)) row.artifacts.push(link);
    }
    row.artifacts = row.artifacts.slice(-30);
    this.emit("change");
  }

  end(id: string, status: Activity["status"]): void {
    const row = this.entries.get(id);
    if (!row) return;
    Object.assign(row, { status, ended: Date.now(), shells: 0 });
    this.cancellations.delete(id);
    this.emit("change");
  }

  cancel(id: string): boolean {
    const cancel = this.cancellations.get(id);
    if (!cancel) return false;
    this.cancellations.delete(id);
    cancel();
    return true;
  }

  artifacts(): ArtifactLink[] {
    return [...new Map([...this.entries.values()].flatMap((r) => r.artifacts).map((a) => [a.url, a])).values()];
  }
}

export const activities = new ActivityStore();

/** A real, fixed batch denominator. Settled units are not proof of task success. */
export function startActivityBatch(label: string, total: number, store = activities) {
  const id = `batch-${randomUUID()}`;
  let settled = 0;
  let failed = 0;
  let finished = false;
  if (total > 0) {
    store.start(id, label, `${total} scheduled tasks`);
    store.update(id, { phase: "tool", stepTotal: total });
  }
  return {
    id,
    settle(ok: boolean): void {
      if (finished || settled >= total) return;
      settled++;
      if (!ok) failed++;
      store.update(id, { step: settled, lastProgress: Date.now(),
        task: `${settled}/${total} settled${failed ? ` · ${failed} failed` : ""}` });
    },
    finish(): void {
      if (finished) return;
      finished = true;
      store.end(id, failed || settled < total ? "failed" : "done");
    },
  };
}

/** A bounded snapshot on a separate pipe: never mixes metrics into agent stdout. */
export function attachActivity(session: { subscribe: (cb: (event: any) => void) => () => void },
  store = activities, id = "main"): () => void {
  let settledInputTokens = 0;
  let settledOutputTokens = 0;
  let approximateOutputTokens = 0;
  let chars = 0;
  let lastSent = 0;
  let failed = false;
  const tools = new Map<string, { name: string; args: any }>();
  const send = (force = false) => {
    if (process.env.UNDER_ACTIVITY_FD !== "3" || (!force && Date.now() - lastSent < 100)) return;
    const row = store.entries.get(id);
    if (!row) return;
    lastSent = Date.now();
    try { writeSync(3, JSON.stringify({ task: row.task, tokens: row.tokens, estimated: row.estimated,
      shells: row.shells, step: row.step, stepTotal: row.stepTotal, tail: row.tail, artifacts: row.artifacts,
      phase: row.phase, lastProgress: row.lastProgress }) + "\n"); } catch { /* optional observer */ }
  };
  const unsub = session.subscribe((event: any) => {
    if (event.type === "agent_start") {
      failed = false;
      const old = store.entries.get(id);
      if (!old || old.status !== "running") {
        const links = old?.artifacts ?? [];
        store.start(id, "main", "working");
        store.update(id, { artifacts: links, tokens: settledInputTokens + settledOutputTokens + approximateOutputTokens });
      }
    } else if (event.type === "message_start" && event.message?.role === "assistant") {
      chars = 0;
      store.update(id, { phase: "waiting", task: "waiting for model", lastProgress: Date.now() });
    } else if (event.type === "prompt_progress") {
      store.update(id, { phase: "prefilling", task: `processing prompt ${event.processed}/${event.total} tokens`, lastProgress: Date.now() });
    } else if (event.type === "message_update") {
      const delta = event.assistantMessageEvent;
      if (typeof delta?.delta === "string") {
        chars += delta.delta.length;
        const phase = delta.type === "thinking_delta" ? "thinking" : delta.type === "text_delta" ? "writing" : "preparing";
        store.update(id, { phase, task: phase === "writing" ? "writing response" : phase === "preparing" ? "preparing tool" : "thinking", lastProgress: Date.now(),
          tokens: settledInputTokens + settledOutputTokens + approximateOutputTokens + Math.ceil(chars / 4), estimated: true,
          ...(delta.type === "text_delta" ? { tail: (store.entries.get(id)?.tail ?? "") + delta.delta } : {}) });
      }
    } else if (event.type === "message_end" && event.message?.role === "assistant") {
      const input = totalInputTokens(event.message.usage);
      const output = event.message.usage?.output;
      if (typeof input === "number" && Number.isFinite(input) && input > 0) settledInputTokens += input;
      if (typeof output === "number" && Number.isFinite(output) && output >= 0) settledOutputTokens += output;
      else approximateOutputTokens += Math.ceil(chars / 4);
      chars = 0;
      failed = event.message.stopReason === "error" || event.message.stopReason === "aborted" || event.message.stopReason === "length";
      store.update(id, { tokens: settledInputTokens + settledOutputTokens + approximateOutputTokens, estimated: approximateOutputTokens > 0 });
    } else if (event.type === "tool_execution_start") {
      tools.set(event.toolCallId, { name: event.toolName, args: event.args });
      const arg = event.args?.command ?? event.args?.path ?? event.args?.url;
      store.update(id, { phase: "tool", lastProgress: Date.now(), task: `${event.toolName}${typeof arg === "string" ? ` ${arg}` : ""}`,
        shells: [...tools.values()].filter((t) => t.name === "bash").length });
    } else if (event.type === "tool_execution_update") {
      store.update(id, { lastProgress: Date.now() });
    } else if (event.type === "tool_execution_end") {
      const tool = tools.get(event.toolCallId);
      tools.delete(event.toolCallId);
      const links: ArtifactLink[] = [];
      if (!event.isError && !event.result?.isError) {
        const artifacts = event.result?.details?.artifacts;
        for (const a of Array.isArray(artifacts) ? artifacts : []) {
          const link = artifactLink(a?.url, a?.name);
          if (link) links.push(link);
        }
        // Only publishing operations qualify. A read/browser result containing a
        // link is not evidence that this run created or uploaded an artifact.
        if (/publish|deploy|upload/i.test(tool?.name ?? "") ||
            /(?:^|[;&|]\s*)(?:npx\s+)?spell\s|\b(?:run\s+)?(?:publish|deploy|upload)\b/i.test(tool?.args?.command ?? "")) {
          const text = (event.result?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
          for (const match of text.matchAll(/https:\/\/[^\s<>"'`]+/g)) {
            const link = artifactLink(match[0].replace(/[),.;]+$/, ""));
            if (link) links.push(link);
          }
        }
      }
      const active = [...tools.values()][0];
      const arg = active?.args?.command ?? active?.args?.path ?? active?.args?.url;
      store.update(id, { phase: active ? "tool" : "waiting", lastProgress: Date.now(),
        task: active ? `${active.name}${typeof arg === "string" ? ` ${arg}` : ""}` : "waiting for model",
        shells: [...tools.values()].filter((t) => t.name === "bash").length, artifacts: links,
        step: (store.entries.get(id)?.step ?? 0) + 1 });
    } else if (event.type === "auto_retry_start") {
      store.update(id, { phase: "retrying", lastProgress: Date.now(), task: `retrying ${event.attempt}/${event.maxAttempts} in ${Math.ceil(event.delayMs / 1000)}s` });
    } else if (event.type === "compaction_start") {
      store.update(id, { phase: "compacting", lastProgress: Date.now(), task: "compacting conversation" });
    } else if (event.type === "compaction_end") {
      store.update(id, { phase: "waiting", lastProgress: Date.now(), task: "waiting for model" });
    } else if (event.type === "agent_settled") {
      tools.clear();
      store.update(id, { completion: (store.entries.get(id)?.step ?? 0) > 0 ? "response-complete" : "reply-only" });
      store.end(id, failed ? "failed" : "done");
    }
    send(event.type === "message_end" || event.type === "tool_execution_end" || event.type === "agent_settled");
  });
  return () => { send(true); unsub(); };
}
