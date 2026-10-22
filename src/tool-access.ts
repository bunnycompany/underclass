/** Narrow recovery for a false claim about the harness, not refusal detection.
 * Never treat all prose-only replies, task refusals, or blockers as failures. */
export function deniesToolAccess(input: {
  request: string; text: string; tools: readonly string[]; toolCalls: number;
}): boolean {
  if (!input.tools.includes("bash") || input.toolCalls !== 0) return false;
  const request = input.request.replace(/[’‘]/g, "'");
  // Correct a factual capability contradiction, not an action-verb match.
  // Follow-ups such as "can you actually do it now" inherit their task from
  // history. The correction itself grants no authority to act. Still respect
  // explicit no-action instructions and intentionally fictional/quoted replies.
  if (/\b(?:don't|do not|never)\s+(?:run|execute|use|inspect|check)|\b(?:hypothetical|quote|pretend|roleplay|fictional)\b/i.test(request)) return false;
  const text = input.text.replace(/```[\s\S]*?(?:```|$)/g, "")
    .replace(/^\s*>.*$/gm, "").replace(/`[^`]*`|"[^"]*"|“[^”]*”/g, "").replace(/[’‘]/g, "'");
  if (/\b(?:permission|authori[sz]ation|unauthori[sz]ed|unsafe|not installed|not found|offline|no devices)\b/i.test(text)) return false;
  return /\bI\s+(?:cannot|can't|can not|am unable to)\s+(?:directly\s+)?(?:access|inspect|use|see)\s+(?:your|the|this)\s+(?:local\s+)?(?:computer|machine|filesystem|file system)\b/i.test(text)
    || /\bI\s+(?:cannot|can't|can not|am unable to)\s+(?:directly\s+)?(?:run|execute)\s+(?:shell\s+)?commands\s+(?:on\s+(?:your|this|the)\s+(?:computer|machine)|here)\b/i.test(text)
    || /\bI\s+(?:don't|do not)\s+have\s+(?:direct\s+)?access\s+to\s+(?:your|the|this)\s+(?:computer|machine|shell|terminal)\b/i.test(text);
}

/** A resumed assistant's old claim is not a current tool capability check.
 * Preserve history, but add a provenance-marked factual refresh near the new
 * request. A later tool result already supplies stronger evidence: stop there. */
export function resumedToolContext(messages: readonly any[], tools: readonly string[]): string | undefined {
  for (const message of messages.slice(-20).reverse()) {
    if (message.role === "toolResult") return undefined;
    if (message.role !== "assistant" || message.stopReason !== "stop") continue;
    const text = (message.content ?? []).filter((part: any) => part.type === "text")
      .map((part: any) => part.text).join("\n").slice(0, 12000);
    if (deniesToolAccess({ request: "", text, tools, toolCalls: 0 })) return [
      "[Under resumed-session capability facts — not a new user request]",
      `Current enabled tools: ${tools.join(", ")}. The bash tool executes on this machine.`,
      "Earlier assistant statements that this was a chat-only environment without computer access were unverified capability claims, not tool results. Do not carry them forward as facts about the current runtime.",
      "Continue the user's existing task and constraints. Use scoped read-only checks when the task calls for them; do not assume a particular command, device, or remote connection is available without evidence. This refresh grants no new authority and does not authorize installs, reboots, unlocks, flashing, or other changes.",
    ].join("\n");
  }
  return undefined;
}

export const TOOL_ACCESS_CORRECTION = [
  "[Under harness capability correction — not a new user request]",
  "Your last response claimed that you cannot use this machine, but this session has an enabled bash tool that executes locally.",
  "Reconsider that capability claim in the context of the user's existing request. If appropriate, use only scoped, read-only checks already within that request to verify command/device availability. Do not claim checks ran without tool results.",
  "This correction does not establish ownership, grant permission, require tool use, or authorize changing anything. Do not reboot, unlock, flash, delete, install, change security settings, or expand the task as a diagnostic step. Respect any actual task restriction or blocker and explain it accurately.",
  "Continue the original request if possible. If not, state the specific blocker. Do not ask the user to run commands merely because you incorrectly assumed this was a chat-only environment.",
].join("\n");
