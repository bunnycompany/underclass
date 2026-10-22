export interface TokenUsage { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
const count = (n?: number) => typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;

/** Pi splits input into uncached, cache-read and cache-write categories. */
export function totalInputTokens(usage?: TokenUsage): number {
  return count(usage?.input) + count(usage?.cacheRead) + count(usage?.cacheWrite);
}

export function sessionUsage(
  session: { messages: any[]; getSessionStats?: () => any },
  sinceIndex = 0,
  includeAbandonedBranches = false,
): { input: number; output: number; cacheRead: number; cacheWrite: number; sawUsage: boolean } {
  const usages: TokenUsage[] = includeAbandonedBranches && session.getSessionStats
    ? [session.getSessionStats().tokens]
    : session.messages.slice(sinceIndex).map((m) => m.usage).filter(Boolean);
  let input = 0, output = 0, cacheRead = 0, cacheWrite = 0;
  for (const u of usages) {
    input += totalInputTokens(u);
    output += count(u.output);
    cacheRead += count(u.cacheRead);
    cacheWrite += count(u.cacheWrite);
  }
  return { input, output, cacheRead, cacheWrite, sawUsage: input > 0 || output > 0 };
}
