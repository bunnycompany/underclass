export interface StreamHealth {
  requestId: number;
  end: "checkpoint" | "eof" | "aborted" | "cancelled" | "read-error";
  bytes: number;
  dataLines: number;
  invalidLines: number;
  oversizedLines: number;
  contentCharacters: number;
  reasoningCharacters: number;
  toolArgumentCharacters: number;
  toolDeltas: number;
  finishSeen: boolean;
  doneSeen: boolean;
  errorSeen: boolean;
  usageSeen: boolean;
  unterminatedLine: boolean;
}

/** Structural counters only. Never retain or report payloads, IDs or headers. */
export function streamHealthObserver(requestId: number, report: (health: StreamHealth) => void,
  options: { checkpoints?: boolean } = {}) {
  const decoder = new TextDecoder();
  let pending = "", oversized = false, finished = false;
  let nextCheckpoint = 1;
  const state = { requestId, bytes: 0, dataLines: 0, invalidLines: 0, oversizedLines: 0,
    contentCharacters: 0, reasoningCharacters: 0, toolArgumentCharacters: 0, toolDeltas: 0,
    finishSeen: false, doneSeen: false, errorSeen: false, usageSeen: false };
  const emit = (end: StreamHealth["end"], unterminatedLine: boolean) => {
    // Independent snapshots: reporting must neither alter counters nor end a stream.
    try { report(Object.freeze({ ...state, end, unterminatedLine })); }
    catch { /* diagnostics cannot break inference */ }
  };
  return {
    observe(bytes: Uint8Array) {
      if (finished) return;
      state.bytes += bytes.byteLength;
      const parts = decoder.decode(bytes, { stream: true }).split("\n");
      for (let i = 0; i < parts.length; i++) {
        if (!oversized) {
          pending += parts[i];
          if (pending.length > 65_536) { pending = ""; oversized = true; state.oversizedLines++; }
        }
        if (i === parts.length - 1) continue;
        if (!oversized && pending.startsWith("data:")) {
          state.dataLines++;
          const value = pending.slice(5).trim();
          if (value === "[DONE]") state.doneSeen = true;
          else try {
            const chunk = JSON.parse(value);
            if (chunk?.error) state.errorSeen = true;
            if (chunk?.usage) state.usageSeen = true;
            for (const choice of Array.isArray(chunk?.choices) ? chunk.choices : []) {
              if (choice?.finish_reason) state.finishSeen = true;
              const delta = choice?.delta;
              if (typeof delta?.content === "string") state.contentCharacters += delta.content.length;
              for (const field of ["reasoning_content", "reasoning", "reasoning_text"]) {
                if (typeof delta?.[field] === "string") state.reasoningCharacters += delta[field].length;
              }
              for (const tool of Array.isArray(delta?.tool_calls) ? delta.tool_calls : []) {
                state.toolDeltas++;
                if (typeof tool?.function?.arguments === "string") state.toolArgumentCharacters += tool.function.arguments.length;
              }
            }
          } catch { state.invalidLines++; }
          // At most sixteen checkpoints per request, even for endless streams.
          // No timer and no watchdog updates; hard kills retain already-written evidence.
          if (options.checkpoints && state.dataLines === nextCheckpoint && nextCheckpoint <= 32_768) {
            emit("checkpoint", false);
            nextCheckpoint *= 2;
          }
        }
        pending = ""; oversized = false;
      }
    },
    finish(end: Exclude<StreamHealth["end"], "checkpoint">) {
      if (finished) return;
      finished = true;
      emit(end, oversized || pending.trim().length > 0);
      pending = "";
    },
  };
}
