const EDIT_TOOLS = new Set(["edit", "write", "hash_edit", "batch_edit", "line_anchored_edit"]);

/** Detect consecutive rejected edit calls, including overlapping tool calls. */
export function createRepeatedEditGuard(threshold = 2) {
  const pending = new Map<string, string>();
  let consecutiveFailures = 0;
  let tripped = false;
  let armed = true;
  return {
    setArmed(value: boolean): void {
      armed = value;
      pending.clear();
      consecutiveFailures = 0;
      tripped = false;
    },
    observe(event: any): boolean {
      if (!armed) return false;
      if (event?.type === "tool_execution_start" && EDIT_TOOLS.has(event.toolName)) {
        pending.set(String(event.toolCallId ?? ""), event.toolName);
        return tripped;
      }
      if (event?.type === "tool_execution_start" && !EDIT_TOOLS.has(event.toolName)) {
        consecutiveFailures = 0;
        return false;
      }
      if (tripped) return true;
      if (event?.type !== "tool_execution_end" || !EDIT_TOOLS.has(event.toolName)) return false;
      const id = String(event.toolCallId ?? "");
      const payload = pending.get(id);
      pending.delete(id);
      if (!payload) return false;
      if (!event.isError && !event.result?.isError) {
        consecutiveFailures = 0;
        return false;
      }
      consecutiveFailures++;
      tripped = consecutiveFailures >= threshold;
      return tripped;
    },
  };
}
