import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

type StreamArgs = Parameters<ModelRuntime["streamSimple"]>;
type SdkStream = ReturnType<ModelRuntime["streamSimple"]>;
type Event = SdkStream extends AsyncIterable<infer E> ? E : never;
type Message = Awaited<ReturnType<SdkStream["result"]>>;
type Stream = AsyncIterable<Event> & { result(): Promise<Message> };

/** Fixed lookahead, including whitespace. Longer ambiguous prefixes pass through. */
export const MODEL_PROTOCOL_PREFIX_LIMIT = 256;
// Keep this fixed: model IDs, raw output and transport errors can match pi's
// broad retry regex (even a model name containing a status code).
export const MODEL_PROTOCOL_ERROR = "Model protocol incompatibility: raw control header in assistant text. Check the model's chat template and endpoint protocol support, or select a compatible model.";

type Verdict = "pending" | "text" | "header";
const roles = ["", "assistant ", "<|start|>assistant "];

function classify(prefix: string): Verdict {
  const line = prefix.replace(/^(?:[ \t]*\r?\n)*/, "");
  // Markdown indented code is an explicit quotation, like fences/backticks.
  if (/^(?: {4}| {0,3}\t)/.test(line)) return "text";
  const text = line.replace(/^ {0,3}/, "");
  let pending = false;
  for (const role of roles) {
    const start = `${role}to=`;
    if (start.startsWith(text)) { pending = true; continue; }
    if (!text.startsWith(start)) continue;
    const rest = text.slice(start.length);
    const recipient = /^[A-Za-z0-9_.-]+/.exec(rest)?.[0];
    if (!recipient) continue;
    const delimiter = rest.slice(recipient.length);
    if (delimiter.startsWith("<|message|>")) return "header";
    if ("<|message|>".startsWith(delimiter)) pending = true;
  }
  return pending ? "pending" : "text";
}

/**
 * Wrap before creating sessions. Uses only the public AsyncIterable/result
 * surface; no pi-ai import or dependency on the SDK's event queue internals.
 * Like the SDK stream, this has one event consumer. result() also works alone
 * (completeSimple), draining without an additional unbounded event queue.
 */
export function withModelProtocolGuard(runtime: { streamSimple: (...args: StreamArgs) => Stream }): void {
  const original = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options = {}) => {
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const source = original(model, context, { ...options, signal });
    let resolve!: (message: Message) => void;
    let reject!: (error: unknown) => void;
    const result = new Promise<Message>((yes, no) => { resolve = yes; reject = no; });
    // Iteration can throw without anyone requesting result().
    void result.catch(() => {});
    let started = false, settled = false;
    let accepted = false, textIndex = -1, held = "";

    function inspect(message: Message, final: boolean): Verdict {
      if (accepted) return "text";
      if (textIndex < 0) textIndex = message.content.findIndex((part) => part.type === "text");
      const part = message.content[textIndex];
      const text = part?.type === "text" ? part.text : "";
      const verdict = classify(text.slice(0, MODEL_PROTOCOL_PREFIX_LIMIT));
      if (verdict === "header") return verdict;
      accepted = verdict === "text" || final || text.length >= MODEL_PROTOCOL_PREFIX_LIMIT;
      return accepted ? "text" : "pending";
    }

    function failure(message: Message): Message {
      controller.abort();
      // Do not retain any of the rejected text, tools, diagnostics or raw error.
      return { role: "assistant", content: [], api: message.api, provider: message.provider,
        model: message.model, timestamp: message.timestamp, usage: structuredClone(message.usage),
        stopReason: "error", errorMessage: MODEL_PROTOCOL_ERROR };
    }

    function* forward(event: Event): Generator<Event> {
      const final = event.type === "done" || event.type === "error";
      const message = event.type === "done" ? event.message : event.type === "error" ? event.error : event.partial;
      let verdict = inspect(message, final || (event.type === "text_end" && event.contentIndex === textIndex));
      if (verdict === "pending" && event.type === "text_delta" && event.contentIndex === textIndex) {
        // Bound retained text even for a stream whose partial lags its delta.
        const prefix = held + event.delta.slice(0, MODEL_PROTOCOL_PREFIX_LIMIT - held.length);
        verdict = classify(prefix);
        if (verdict === "text" || prefix.length >= MODEL_PROTOCOL_PREFIX_LIMIT) {
          accepted = verdict !== "header";
          if (accepted) verdict = "text";
        }
      }
      if (verdict === "header") {
        const error = failure(message);
        held = "";
        settled = true;
        resolve(error);
        yield { type: "error", reason: "error", error };
        return;
      }
      if (verdict === "pending") {
        if (event.type === "text_delta" && event.contentIndex === textIndex && event.delta) {
          // A pending prefix is shorter than the limit. Coalesce tiny deltas;
          // never retain an event list or copies of a growing thinking block.
          held += event.delta;
          return;
        }
        if ("partial" in event) {
          // SDK partials are mutable and may already include later deltas. A
          // shallow message copy still leaks through its shared content array.
          // Thinking strings are immutable: snapshot the block without copying
          // its growing text on every delta (quadratic work on long reasoning).
          yield { ...event, partial: { ...message, content: message.content.map((part) =>
            part.type === "text" ? { ...part, text: "" } : part.type === "thinking" ? { ...part } : structuredClone(part)) } };
          return;
        }
      }
      if (held) {
        const delta = held;
        held = "";
        yield { type: "text_delta", contentIndex: textIndex, delta, partial: message };
      }
      if (final) {
        settled = true;
        resolve(message);
      }
      yield event;
    }

    const iterator = (async function* (): AsyncGenerator<Event> {
      const upstream = source[Symbol.asyncIterator]();
      try {
        while (!settled) {
          const next = await upstream.next();
          if (next.done) {
            const message = await source.result();
            // Some public streams finish via result() without a terminal event.
            // Preserve its actual stop reason; never manufacture success.
            if (message.stopReason === "pending") {
              controller.abort();
              yield* forward({ type: "error", reason: "error", error: {
                ...message, stopReason: "error", errorMessage: "Model stream ended without a terminal stop reason.",
              } });
            } else yield* forward(message.stopReason === "error" || message.stopReason === "aborted"
              ? { type: "error", reason: message.stopReason, error: message }
              : { type: "done", reason: message.stopReason, message });
          } else yield* forward(next.value);
        }
      } catch (error) {
        reject(error);
        throw error;
      } finally {
        if (!settled) {
          controller.abort();
          reject(new Error("Model stream consumption cancelled"));
        }
        // A broken provider need not cooperate for the guard to finish.
        void upstream.return?.().catch(() => {});
      }
    })();
    const guarded: Stream = {
      [Symbol.asyncIterator]() { started = true; return iterator; },
      async result() {
        // Allow a concurrent iterator to claim the stream in this microtask.
        await Promise.resolve();
        if (!started && !settled) for await (const _event of guarded) { /* result-only consumer */ }
        return result;
      },
    };
    return guarded;
  };
}
