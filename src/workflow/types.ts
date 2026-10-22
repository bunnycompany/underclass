import type { TSchema } from "typebox";
import type { AgentRunner } from "../runner.js";
import type { PoolEntry } from "./pool.js";

/**
 * Declared at the top of every workflow script. Read before the body runs, so
 * `--dry-run` can print what a script intends to do without spawning anything.
 */
export interface WorkflowMeta {
  name: string;
  description: string;
  /** Shown when listing saved workflows. */
  whenToUse?: string;
  phases?: Array<{ title: string; detail?: string }>;
  /**
   * When true, `under workflow` refuses to start this script unless a verify
   * (test/build) command is known — either auto-discovered or given via
   * `--verify`. For a script whose checkpoints run unattended for hours, an
   * unverified commit and a correct one are indistinguishable until a human
   * looks, so there is no safe default here to silently fall back to.
   */
  requiresVerify?: boolean;
}

/** Per-call knobs for {@link WorkflowHooks.agent}. */
export interface AgentOptions {
  /** Display name for this agent; defaults to a truncation of the prompt. */
  label?: string;
  /**
   * Progress group. Set this explicitly inside parallel()/pipeline() stages —
   * the ambient phase() is global state and a concurrent stage would otherwise
   * file its agents under whichever phase happened to be current.
   */
  phase?: string;
  /**
   * When set, the agent is required to answer with one JSON object satisfying
   * this schema, and `agent()` returns the parsed object instead of text.
   */
  schema?: TSchema;
  /** Model override for this agent (`provider/model`), else the run's default. */
  model?: string;
  /** Tool allowlist for this agent. Defaults to read-only unless it mutates. */
  tools?: string[];
  /**
   * `"worktree"` gives the agent its own git worktree and branch, so agents that
   * write files can run concurrently without fighting over the tree. Costs a
   * checkout each; omit it for the read-and-report agents that are the majority.
   */
  isolation?: "worktree";
  /**
   * Run this agent inside a worktree the CALLER already created and owns the
   * lifecycle of, instead of `isolation: "worktree"`'s self-allocate-one-per-call
   * behavior. For a sequential run of many small agent() calls meant to land on
   * ONE shared branch (each building on the last), self-allocation is the wrong
   * shape — every call would fork its own worktree from the same base and never
   * see a sibling call's commits. When set, the agent still gets mutating tools
   * and still commits on success (same `settleWorktree` path), but the worktree
   * is never removed and the branch never deleted afterward — that teardown is
   * the caller's job, once, at the end of the whole sequence.
   */
  worktree?: { path: string; branch: string };
  /** Hard timeout for this agent, overriding the run default. */
  timeoutSec?: number;
  /** Set false to execute a repair even when resume has a matching answer. */
  replay?: boolean;
}

/** One agent call as it actually happened — the unit the journal records. */
export interface AgentRecord {
  id: number;
  label: string;
  phase: string;
  status: "ok" | "failed" | "skipped";
  ms: number;
  tokensIn: number;
  tokensOut: number;
  /**
   * Model this agent was explicitly pinned to (per-call `model:` or the run's
   * `-m`). Absent for pool-placed agents — their `endpoint` label IS the model
   * spec — and for agents that inherited the child's own default resolution.
   */
  model?: string;
  /** Branch, when the agent ran under worktree isolation. */
  branch?: string;
  /** Pool entry this agent was placed on, when a pool was in play. */
  endpoint?: string;
  /** Commit the agent's isolated work landed on, when it changed anything. */
  committed?: string;
  /** Git range observed around a pinned-worktree call, including self-commits. */
  checkpoint?: { base: string; head: string };
  /**
   * Worktree retained after a failed commit or an ambiguous mutating failure
   * (recoveryNeeded), including clean/ignored-only trees with possible external
   * effects. Named in the report so the user has a recovery path.
   */
  worktree?: string;
  error?: string;
  /** Transient-failure retries this agent needed (429, dropped connection, 5xx). */
  retries?: number;
  /** Fallback model the agent ended up on after its primary kept failing. */
  fallbackModel?: string;
  /** A failed mutating call may have effects; do not blindly replay its task. */
  recoveryNeeded?: boolean;
}

/** Token accounting for the run, shared by every agent it spawns. */
export interface Budget {
  /** Soft admission budget in output tokens, or null when the run is unbounded. */
  total: number | null;
  spent(): number;
  remaining(): number;
}

/** Agent data plus the evidence a checkpoint-aware workflow needs on resume. */
export interface AgentCallResult {
  value: any;
  record: AgentRecord;
  replayed: boolean;
}

/** The globals a workflow script body is executed with. */
export interface WorkflowHooks {
  agent(prompt: string, opts?: AgentOptions): Promise<any>;
  agentWithRecord(prompt: string, opts?: AgentOptions): Promise<AgentCallResult>;
  /** Mark the run failed while returning its partial result to the caller. */
  fail<T>(message: string, value: T): T;
  parallel<T>(thunks: Array<() => Promise<T>>): Promise<Array<T | null>>;
  pipeline(items: any[], ...stages: Array<(prev: any, item: any, index: number) => any>): Promise<any[]>;
  phase(title: string): void;
  log(message: string): void;
  args: any;
  budget: Budget;
}

export interface RunWorkflowOptions {
  /** Path to the script, or its source directly (for tests and built-ins). */
  scriptPath?: string;
  source?: string;
  /** Value exposed to the script as `args`. */
  args?: unknown;
  /** Any directory inside the target repo. */
  repoDir: string;
  /** Spawns one child agent. Injected so the suite can run without a model. */
  runner: AgentRunner;
  /**
   * Max agents in flight at once, or "auto" to let the scheduler find the
   * width the endpoint can actually feed (AIMD over observed agent latency).
   */
  concurrency?: number | "auto";
  /**
   * Soft output-token admission budget, checked against completed-agent usage
   * before starting each agent. Already-running agents and their retries may
   * overshoot; this does not interrupt them or cap an individual response.
   */
  budgetTokens?: number;
  /** Default per-agent timeout. */
  timeoutSec?: number;
  /**
   * Kill an agent that has produced NO output for this long. Unlike timeoutSec
   * this cannot misfire on a slow-but-progressing agent — a child streaming
   * tokens or tool markers is alive however long it takes — so it is the guard
   * that distinguishes "queued behind the GPU" from "wedged".
   */
  stallSec?: number;
  /**
   * Endpoints to spread agents across. On one GPU, N concurrent agents queue
   * and inflate per-agent latency ~N×; a second server is the only true second
   * lane. Agents with an explicit per-call `model:` bypass the pool.
   */
  pool?: PoolEntry[];
  /** Resume from this run's journal, replaying the unchanged prefix. */
  resumeFromRunId?: string;
  /** Parse meta and report the plan without spawning anything. */
  dryRun?: boolean;
  log?: (msg: string) => void;
  /** Where journals live (default: <repo>/.underclass/workflows). */
  stateDir?: string;
  /** Token-usage source, injected by tests so telemetry stays out of the suite. */
  usage?: (tag: string) => { tokensIn: number; tokensOut: number };
  /**
   * Run-level model selection, folded into the resume key. It reaches agents
   * through the runner's passthrough args rather than through any option here,
   * so resume cannot see it otherwise — and would replay another model's work.
   */
  modelSalt?: string;
  /**
   * Ordered models for automatic whole-prompt fallback with explicitly
   * read-only toolsets: after transient retries, an unavailable model, or an
   * invalid answer. Mutating failures are not automatically replayed; their
   * effects must be preserved and verified/recovered before further work.
   */
  fallbackModels?: string[];
  /**
   * Automatic whole-prompt transient retries per model for explicitly read-only
   * toolsets (default 2). Mutating failures require verification/recovery instead.
   */
  transientRetries?: number;
  /** Backoff for read-only automatic transient retries, doubling each time (default 20s). */
  transientBackoffMs?: number;
}

export interface WorkflowReport {
  runId: string;
  meta: WorkflowMeta;
  /** Whatever the script returned. */
  value: unknown;
  agents: AgentRecord[];
  ms: number;
  tokensIn: number;
  tokensOut: number;
  /** Script exception, explicit fail(), or runtime limit; partial value/agents survive. */
  error?: string;
  dryRun?: boolean;
  /** Branches left behind by worktree-isolated agents that committed work. */
  branches: string[];
}

/** Injected into every agent so a child cannot start a workflow of its own. */
export const WORKFLOW_CHILD_ENV: Readonly<Record<string, string>> = {
  UNDER_FANOUT_DEPTH: "1",
  UNDER_WORKFLOW_DEPTH: "1",
};
