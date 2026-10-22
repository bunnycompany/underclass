import { AsyncLocalStorage } from "node:async_hooks";
import { streamHealthObserver, type StreamHealth } from "./stream-health.js";

export const SPLASH_REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type SplashReasoningEffort = typeof SPLASH_REASONING_EFFORTS[number];
export function splashReasoningEffort(value?: string): SplashReasoningEffort | undefined {
  if (value === undefined || value === "default") return undefined;
  if (!(SPLASH_REASONING_EFFORTS as readonly string[]).includes(value)) throw new Error(`Invalid Splash reasoning effort: ${value}`);
  return value as SplashReasoningEffort;
}

export interface PromptProgress {
  requestId: number;
  processed: number;
  total: number;
  cache: number;
  timeMs: number;
}

/** Observe bounded SSE lines while forwarding the original response bytes. */
export function promptProgressObserver(report: (progress: PromptProgress) => void, requestId: number) {
  const decoder = new TextDecoder();
  let pending = "", oversized = false, previous = -1;
  return (bytes: Uint8Array) => {
    const parts = decoder.decode(bytes, { stream: true }).split("\n");
    for (let i = 0; i < parts.length; i++) {
      if (!oversized) {
        pending += parts[i];
        if (pending.length > 65_536) { pending = ""; oversized = true; }
      }
      if (i === parts.length - 1) continue;
      if (!oversized && pending.startsWith("data:")) {
        try {
          const p = JSON.parse(pending.slice(5)).prompt_progress;
          if (p && Number.isSafeInteger(p.total) && p.total > 0 &&
              Number.isSafeInteger(p.processed) && p.processed >= 0 && p.processed <= p.total &&
              Number.isSafeInteger(p.cache) && p.cache >= 0 && p.cache <= p.total &&
              Number.isFinite(p.time_ms) && p.time_ms >= 0 && p.processed > previous) {
            previous = p.processed;
            report({ requestId, processed: p.processed, total: p.total, cache: p.cache, timeMs: p.time_ms });
          }
        } catch { /* ordinary deltas and malformed progress do not affect the stream */ }
      }
      pending = ""; oversized = false;
    }
  };
}

interface Observation { endpoint: string; signal?: AbortSignal; report: (p: PromptProgress) => void; onStreamHealth?: (health: StreamHealth) => void; streamCheckpoints?: boolean }
const observation = new AsyncLocalStorage<Observation>();
let installed = false, requestId = 0;

/** Pi exposes payload hooks but no raw chunk hook. Scope the fetch observer to
 * one runtime request via async context; unrelated requests pass through. */
export function withPromptProgress(runtime: any, modelIds: string[], report: (p: PromptProgress) => void,
  requestOptions: { reasoningEffort?: SplashReasoningEffort; onStreamHealth?: (health: StreamHealth) => void; streamCheckpoints?: boolean } = {}): void {
  if (!modelIds.length) return;
  if (!installed) {
    const fetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const ctx = observation.getStore();
      const response = await fetch(input, init);
      if (!ctx) return response;
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (`${url.origin}${url.pathname}` !== ctx.endpoint || !response.ok ||
          !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return response;
      const id = ++requestId;
      const observe = promptProgressObserver((p) => { if (!ctx.signal?.aborted) ctx.report(p); }, id);
      const health = ctx.onStreamHealth ? streamHealthObserver(id, ctx.onStreamHealth, { checkpoints: ctx.streamCheckpoints }) : undefined;
      const transformed = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(bytes, controller) { health?.observe(bytes); observe(bytes); controller.enqueue(bytes); },
      }));
      let body = transformed;
      if (health) {
        const reader = transformed.getReader();
        const finish = (end: Exclude<StreamHealth["end"], "checkpoint">) => {
          ctx.signal?.removeEventListener("abort", abort);
          health.finish(end);
        };
        const abort = () => finish("aborted");
        if (ctx.signal?.aborted) abort();
        else ctx.signal?.addEventListener("abort", abort, { once: true });
        body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const next = await reader.read();
              if (next.done) { finish("eof"); controller.close(); }
              else controller.enqueue(next.value);
            } catch (error) { finish("read-error"); controller.error(error); }
          },
          cancel(reason) { finish("cancelled"); return reader.cancel(reason); },
        });
      }
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    };
    installed = true;
  }
  const stream = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model: any, context: any, options: any = {}) => {
    if (model.api !== "openai-completions" || !modelIds.includes(`${model.provider}/${model.id}`)) return stream(model, context, options);
    const onPayload = options.onPayload;
    return observation.run({ endpoint: `${model.baseUrl.replace(/\/$/, "")}/chat/completions`, signal: options.signal, report, onStreamHealth: requestOptions.onStreamHealth, streamCheckpoints: requestOptions.streamCheckpoints },
      () => stream(model, context, { ...options, onPayload: async (payload: any, m: any) => {
        const next = (await onPayload?.(payload, m)) ?? payload;
        return { ...next, return_progress: true,
          ...(requestOptions.reasoningEffort ? { reasoning_effort: requestOptions.reasoningEffort } : {}) };
      } }));
  };
}
