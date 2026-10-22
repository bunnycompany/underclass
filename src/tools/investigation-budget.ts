const MUTATING_TOOLS = new Set(["edit", "write", "hash_edit", "batch_edit", "line_anchored_edit", "fan_out"]);

/** Soft call target: finish the current assistant's batch before handing off. */
export function createInvestigationBudget(limit: number) {
  return createToolBatchBudget(limit, (event) => !MUTATING_TOOLS.has(String(event.toolName ?? "")));
}

/** Count completed calls; never cancel an already requested batch at its start. */
export function createToolBatchBudget(limit: number, counts: (event: any) => boolean = () => true) {
  let completed = 0;
  return {
    observe(event: any): boolean {
      if (event?.type === "turn_end") {
        if (["aborted", "error", "length"].includes(event.message?.stopReason)) return false;
        return completed >= limit;
      }
      if (event?.type !== "tool_execution_end" || !counts(event)) return false;
      const errorText = Array.isArray(event.result?.content)
        ? event.result.content.filter((part: any) => part?.type === "text").map((part: any) => part.text).join("\n")
        : "";
      if (event.isError && /was not executed: the response hit the output token limit/i.test(errorText)) return false;
      completed++;
      return false;
    },
    get completed(): number {
      return completed;
    },
  };
}
