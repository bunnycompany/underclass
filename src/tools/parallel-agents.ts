import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { SpawnUnderRunner, fanoutChildEnv, type AgentRunner } from "../runner.js";
import { startActivityBatch } from "../activity.js";

const READ_ONLY_TOOLS = "read,grep,find,ls,repo_search";
const MAX_AGENTS = 4;
const MAX_TASK_CHARS = 8_000;
const MAX_RESULT_CHARS = 8_000;

export function buildSwarmPreflightTasks(issue: string): { name: string; prompt: string }[] {
  const report = issue.trim().slice(0, MAX_TASK_CHARS - 1_000);
  const evidence = "Return concise findings with repository-relative paths and line numbers. Do not edit files or run commands.";
  return [
    {
      name: "source-map",
      prompt: `Independently investigate the reported issue. Find the main implementation path, relevant definitions/callers, and the closest existing tests for each stated behavior. ${evidence}\n\nISSUE:\n${report}`,
    },
    {
      name: "acceptance-map",
      prompt: `Independently investigate the reported issue. Map every explicit reproduction/acceptance case to its source and existing tests; note cases that share an implementation. ${evidence}\n\nISSUE:\n${report}`,
    },
    {
      name: "neighboring-patterns",
      prompt: `Independently investigate the reported issue. Find the closest existing working implementations or abstractions that constrain a correct fix; report concrete evidence, not a speculative patch. ${evidence}\n\nISSUE:\n${report}`,
    },
  ];
}

function tokenUsage(stderr: string): { input: number; output: number } | null {
  const matches = [...stderr.matchAll(/(\d+) in \/ (\d+) out tokens/g)];
  if (!matches.length) return null;
  return matches.reduce((sum, match) => ({ input: sum.input + Number(match[1]), output: sum.output + Number(match[2]) }), { input: 0, output: 0 });
}

/** Parallel research on the caller's checkout; children cannot mutate it. */
export function createParallelAgentsTool(options: {
  modelArgs: string[];
  timeoutSec?: number;
  runnerFactory?: (runnerOptions: { passthroughArgs: string[]; timeoutMs: number; env: Record<string, string> }) => Pick<AgentRunner, "run">;
}) {
  return defineTool({
    name: "parallel_agents",
    label: "Parallel read-only agents",
    description:
      "Run up to four independent repository investigations in parallel against the CURRENT checkout, " +
      "without creating git worktrees. Every child is restricted to read/search tools, so this is safe " +
      "for concurrent exploration, test discovery, and independent reviews but cannot apply edits. " +
      "Use distinct, bounded questions and wait for their findings before editing. For agents that must " +
      "write code, use fan_out, which isolates changes in git worktrees.",
    promptSnippet: "parallel_agents: concurrent read-only repo investigations (no worktrees)",
    parameters: Type.Object({
      tasks: Type.Array(Type.Object({
        name: Type.String({ description: "Short role/task name" }),
        prompt: Type.String({ description: "A self-contained read-only investigation question" }),
      }), { minItems: 1, maxItems: MAX_AGENTS }),
      timeoutSec: Type.Optional(Type.Number({ description: "Per-agent hard timeout in seconds (default 300)" })),
    }),
    execute: async (_toolCallId, params) => {
      const tasks = params.tasks.slice(0, MAX_AGENTS).map((task, index) => ({ ...task, index }));
      const runnerOptions = {
        passthroughArgs: options.modelArgs,
        timeoutMs: Math.max(30, Math.min(params.timeoutSec ?? options.timeoutSec ?? 300, 900)) * 1000,
        env: fanoutChildEnv(),
      };
      const runner = options.runnerFactory?.(runnerOptions) ?? new SpawnUnderRunner(runnerOptions);
      const batch = startActivityBatch("parallel agents", tasks.length);
      const results = await Promise.all(tasks.map(async (task) => {
        const prompt = task.prompt.slice(0, MAX_TASK_CHARS) +
          "\n\nREAD-ONLY: inspect and report evidence; do not edit files, run commands, or delegate further.";
        try {
          const result = await runner.run({
            branch: `research-${task.name.slice(0, 40)}`,
            cwd: process.cwd(),
            prompt,
            args: ["--tools", READ_ONLY_TOOLS],
            timeoutMs: Math.max(30, Math.min(params.timeoutSec ?? options.timeoutSec ?? 300, 900)) * 1000,
            env: fanoutChildEnv(),
          });
          batch.settle(true);
          return {
            name: task.name,
            ok: true,
            text: result.text.slice(0, MAX_RESULT_CHARS),
            tokens: tokenUsage(result.stderr),
            ...(result.truncated ? { truncated: true } : {}),
          };
        } catch (error) {
          batch.settle(false);
          const partial = (error as Error & { partialResult?: { text?: string; truncated?: boolean } })?.partialResult;
          return {
            name: task.name,
            ok: false,
            error: (error instanceof Error ? error.message : String(error)).slice(0, 1000),
            ...(partial?.text?.trim() ? { partialText: partial.text.slice(0, 2_000), partialTruncated: Boolean(partial.truncated || partial.text.length > 2_000) } : {}),
          };
        }
      })).finally(() => batch.finish());
      const text = results.map((r) => "tokens" in r
        ? `## ${r.name}${r.tokens ? ` (${r.tokens.input} in / ${r.tokens.output} out tokens)` : ""}\n${r.text}${r.truncated ? "\n[output truncated]" : ""}`
        : `## ${r.name} (failed: ${r.error})${r.partialText ? `\nPartial, unverified output${r.partialTruncated ? " (truncated)" : ""}:\n${r.partialText}` : ""}`).join("\n\n");
      const tokenTotals = results.reduce((sum, r) => {
        if ("tokens" in r && r.tokens) {
          sum.input += r.tokens.input;
          sum.output += r.tokens.output;
          sum.count++;
        }
        return sum;
      }, { input: 0, output: 0, count: 0 });
      if (tokenTotals.count) {
        process.stderr.write(`under: delegated usage ${tokenTotals.input} in / ${tokenTotals.output} out tokens across ${tokenTotals.count} parallel agent(s)\n`);
      }
      return {
        content: [{ type: "text" as const, text: `Read-only agent findings (${results.filter((r) => r.ok).length}/${results.length} completed):\n\n${text}` }],
        details: { results, tokens: tokenTotals.count ? tokenTotals : null },
      };
    },
  });
}
