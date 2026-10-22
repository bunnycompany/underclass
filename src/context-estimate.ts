/**
 * Categorized breakdown of what's actually costing context right now —
 * system prompt / tool schemas / message history / memory files / skills —
 * in the same units this package has always estimated with: chars/4, pi's
 * own CHARS_PER_TOKEN. Extracted from what used to be a single-number
 * `estimateFirstRequestTokens()` so a caller with its own separate SDK
 * import (packages/hub) can reuse the exact same estimation logic without
 * depending on this package's CLI-shaped bin at all — everything here is
 * duck-typed against plain shapes, the same pattern the original function
 * already used.
 *
 * One correctness subtlety worth stating explicitly: ceiling each category
 * bucket independently (clean integers, good for display) does NOT sum to
 * the same total as ceiling once over the combined character count (what
 * the original single-number estimator did, and what `contextTooSmall`'s
 * refusal threshold is built on). The two can differ by up to
 * `bucketCount - 1` tokens. `collectChars()` below is the one shared
 * source of raw character counts; `categorizeContext()` ceils per bucket
 * for the UI, `estimateFirstRequestTokens()` ceils once over the same raw
 * chars it always did, so the safety-critical call site's behavior does not
 * move by even one token. See context-estimate.test.mjs, which pins this
 * against an independently-transcribed copy of the pre-refactor formula.
 */

const CHARS_PER_TOKEN = 4;
const chars2tok = (chars: number): number => Math.ceil(chars / CHARS_PER_TOKEN);

/** Everything else is classified "mcp" by default — see classifyTool below. */
export const BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read", "bash", "edit", "write", "grep", "find", "ls",
  "repo_search", "hash_edit", "batch_edit", "line_anchored_edit", "class", "fan_out",
]);

export interface ContextBucket {
  tokens: number;
  /** Percent of the resolved context window, or null if no window is known. */
  percent: number | null;
}

export interface ContextBreakdown {
  messages: ContextBucket;
  systemPrompt: ContextBucket;
  systemTools: ContextBucket;
  mcpTools: ContextBucket;
  memoryFiles: ContextBucket;
  skills: ContextBucket;
  reserved: ContextBucket;
  free: ContextBucket;
  /** Sum of every bucket above except `free`. */
  total: number;
  contextWindow: number | null;
}

export interface ContextMeterSession {
  systemPrompt?: string;
  getActiveToolNames?: () => string[];
  getToolDefinition?: (n: string) => { name?: string; description?: string; parameters?: unknown } | undefined;
  messages?: Array<{ role?: string; content?: unknown; usage?: { input?: number; output?: number } }>;
}

export interface ContextMeterResourceLoader {
  getSkills?: () => { skills: Array<{ name: string; description: string }> };
  getAgentsFiles?: () => { agentsFiles: Array<{ path: string; content: string }> };
}

export interface CategorizeContextOptions {
  userPrompt?: string;
  resourceLoader?: ContextMeterResourceLoader;
  /** Total context window for the active model, if known — powers every `percent` field. */
  contextWindow?: number;
  /** Generation safety margin — packages/under/src/config.ts's PI_CONTEXT_SAFETY_TOKENS. */
  reservedTokens?: number;
  /**
   * Classify a tool name as "system" (built-in) or "mcp". Defaults to
   * BUILTIN_TOOL_NAMES membership. pi's ToolDefinition carries no
   * source/origin/mcpServer field anywhere in its public types, so this is a
   * naming convention, not something structurally derivable — it WILL drift
   * as tools are added. Override when the caller knows better.
   */
  classifyTool?: (name: string) => "system" | "mcp";
}

interface RawChars {
  systemPromptChars: number;
  systemToolChars: number;
  mcpToolChars: number;
  userPromptChars: number;
  messageChars: number;
  /** True if any message carried real provider-reported usage (exact, not estimated). */
  sawRealUsage: boolean;
  realUsageTokens: number;
  memoryFileChars: number;
  skillChars: number;
}

function collectChars(session: ContextMeterSession, opts: CategorizeContextOptions): RawChars {
  let systemToolChars = 0;
  let mcpToolChars = 0;
  const classify = opts.classifyTool ?? ((name: string) => (BUILTIN_TOOL_NAMES.has(name) ? "system" : "mcp"));
  try {
    for (const name of session.getActiveToolNames?.() ?? []) {
      const d = session.getToolDefinition?.(name);
      if (!d) continue;
      const n = JSON.stringify({ name: d.name, description: d.description, parameters: d.parameters }).length;
      if (classify(name) === "system") systemToolChars += n;
      else mcpToolChars += n;
    }
  } catch {
    /* estimating is best effort — the static floor in contextTooSmall still applies */
  }

  // Messages: real per-message usage when the endpoint reported it (exact);
  // otherwise chars/4 over content as a fallback, same as the tool/prompt
  // estimate. A fresh session (no messages yet, right after createAgentSession)
  // naturally falls to the chars fallback with an empty message list.
  let messageChars = 0;
  let sawRealUsage = false;
  let realUsageTokens = 0;
  for (const m of session.messages ?? []) {
    const u = m?.usage;
    if (u && ((u.input ?? 0) > 0 || (u.output ?? 0) > 0)) {
      sawRealUsage = true;
      realUsageTokens += (u.input ?? 0) + (u.output ?? 0);
      continue;
    }
    const c = m?.content;
    if (typeof c === "string") messageChars += c.length;
    else if (Array.isArray(c)) {
      for (const b of c as unknown[]) {
        const block = b as { type?: string; text?: unknown };
        if (block?.type === "text" && typeof block.text === "string") messageChars += block.text.length;
      }
    }
  }

  let memoryFileChars = 0;
  try {
    const files = opts.resourceLoader?.getAgentsFiles?.()?.agentsFiles ?? [];
    for (const f of files) memoryFileChars += f.content.length;
  } catch {
    /* no resource loader, or it threw — report zero rather than guessing */
  }

  let skillChars = 0;
  try {
    const skills = opts.resourceLoader?.getSkills?.()?.skills ?? [];
    for (const s of skills) skillChars += (s.name?.length ?? 0) + (s.description?.length ?? 0);
  } catch {
    /* same as above */
  }

  return {
    systemPromptChars: (session.systemPrompt ?? "").length,
    systemToolChars,
    mcpToolChars,
    userPromptChars: (opts.userPrompt ?? "").length,
    messageChars,
    sawRealUsage,
    realUsageTokens,
    memoryFileChars,
    skillChars,
  };
}

function bucket(tokens: number, contextWindow: number | undefined): ContextBucket {
  return { tokens, percent: contextWindow ? Math.round((tokens / contextWindow) * 1000) / 10 : null };
}

export function categorizeContext(session: ContextMeterSession, opts: CategorizeContextOptions = {}): ContextBreakdown {
  const raw = collectChars(session, opts);
  const cw = opts.contextWindow;

  // The messages bucket blends real usage (exact) with a chars-based estimate
  // for the user prompt / any messages without reported usage — labelled by
  // the caller with a "~" only when sawRealUsage is false (see hub UI plan).
  const messageTokens = raw.realUsageTokens + chars2tok(raw.messageChars + raw.userPromptChars);

  const messages = bucket(messageTokens, cw);
  const systemPrompt = bucket(chars2tok(raw.systemPromptChars), cw);
  const systemTools = bucket(chars2tok(raw.systemToolChars), cw);
  const mcpTools = bucket(chars2tok(raw.mcpToolChars), cw);
  const memoryFiles = bucket(chars2tok(raw.memoryFileChars), cw);
  const skills = bucket(chars2tok(raw.skillChars), cw);
  const reserved = bucket(opts.reservedTokens ?? 0, cw);

  const total =
    messages.tokens + systemPrompt.tokens + systemTools.tokens + mcpTools.tokens +
    memoryFiles.tokens + skills.tokens + reserved.tokens;
  const free = bucket(cw ? Math.max(0, cw - total) : 0, cw);

  return { messages, systemPrompt, systemTools, mcpTools, memoryFiles, skills, reserved, free, total, contextWindow: cw ?? null };
}

/**
 * The first request the way pi will bill it: chars/4 over the resolved
 * system prompt, every ACTIVE tool schema, and the user's prompt — summed
 * ONCE, then ceiled ONCE, exactly as this function computed it before the
 * categorized breakdown existed. Deliberately does NOT sum
 * categorizeContext()'s already-ceiled buckets — see this file's module
 * doc comment for why that would move contextTooSmall's refusal threshold.
 */
export function estimateFirstRequestTokens(
  session: {
    systemPrompt?: string;
    getActiveToolNames?: () => string[];
    getToolDefinition?: (n: string) => { name?: string; description?: string; parameters?: unknown } | undefined;
  },
  userPrompt: string,
): number {
  const raw = collectChars(session, { userPrompt });
  const chars = raw.systemPromptChars + raw.userPromptChars + raw.systemToolChars + raw.mcpToolChars;
  return chars2tok(chars);
}
