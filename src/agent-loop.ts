import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PromptProgress } from "./prompt-progress.js";
import { createHash } from "node:crypto";

/** A missing timeout must not turn an exploratory shell command into a daemon. */
export function withBashTimeout<T extends ToolDefinition<any, any>>(tool: T, seconds = 120): T {
  const execute = tool.execute.bind(tool);
  return { ...tool,
    description: `${tool.description} Default timeout: ${seconds} seconds; pass timeout explicitly for longer builds/tests.`,
    execute: (id, params, signal, onUpdate, ctx) => {
      const input = params as Record<string, unknown>;
      return execute(id, { ...input, timeout: input.timeout ?? seconds }, signal, onUpdate, ctx);
    },
  } as T;
}

/**
 * Thin wrapper around AgentSession that passes through to pi's native
 * session and tools. Pi handles context compaction automatically via
 * its event-driven compaction system.
 */
export class AutoCompactingSession {
  private running = false;
  private cancelled = false;
  private userCancelled = false;
  private stopError: string | undefined;
  private boundedStop = false;
  private progressHook?: () => void;
  private progressRequest = -1;
  private processedPrompt = 0;
  private progressListeners = new Set<(event: any) => void>();
  constructor(private session: AgentSession, private options: {
    stallMs?: number;
    timeoutMs?: number;
    notify?: (text: string) => void;
  } = {}) {}

  get isBusy(): boolean { return this.running; }
  get errorMessage(): string | undefined { return this.stopError ?? this.session.agent.state.errorMessage; }
  get interrupted(): boolean { return this.cancelled || this.boundedStop; }
  get cancelledByUser(): boolean { return this.userCancelled; }
  get stoppedByGuard(): boolean { return this.boundedStop; }
  get truncated(): boolean { return (this.session.messages.at(-1) as any)?.stopReason === "length"; }

  reportPromptProgress(p: PromptProgress): void {
    if (!this.running || this.cancelled || this.boundedStop) return;
    if (p.requestId !== this.progressRequest) { this.progressRequest = p.requestId; this.processedPrompt = 0; }
    if (p.processed <= this.processedPrompt) return;
    this.processedPrompt = p.processed;
    this.progressHook?.();
    for (const listener of this.progressListeners) listener({ type: "prompt_progress", ...p });
  }

  async prompt(text: string, options?: Parameters<AgentSession["prompt"]>[1]): Promise<void> {
    return this.runGuarded(() => this.session.prompt(text, options));
  }

  /** Preserve harness provenance in history instead of inventing a user turn. */
  async correctToolAccess(content: string): Promise<void> {
    return this.runGuarded(() => this.session.sendCustomMessage({
      customType: "under-tool-access-correction", content, display: true,
    }, { triggerTurn: true }));
  }

  private async runGuarded(run: () => Promise<void>): Promise<void> {
    this.running = true;
    this.cancelled = false;
    this.userCancelled = false;
    this.stopError = undefined;
    this.boundedStop = false;
    this.progressRequest = -1;
    this.processedPrompt = 0;
    const stallMs = this.options.stallMs ?? 180_000;
    const notify = this.options.notify ?? ((message) => process.stderr.write(`under: ${message}\n`));
    let lastProgress = Date.now();
    let warned = false;
    let stopped: string | undefined;
    let retries = 0;
    const tools = new Set<string>();
    const calls = new Map<string, string>();
    let lastResult = "";
    let repeats = 0;
    // Retain fingerprints, not potentially large tool outputs. Five repeats of
    // an exact 2–8-call cycle are just as stuck as five identical single calls.
    const resultHistory: string[] = [];
    const stop = (reason: string) => {
      if (stopped || this.cancelled) return;
      stopped = reason;
      this.boundedStop = true;
      notify(`${reason}; stopping this turn. Your session is preserved; use --continue after restarting.`);
      this.session.abortCompaction();
      void this.session.abort();
    };
    const progress = () => { lastProgress = Date.now(); warned = false; };
    this.progressHook = progress;
    const detach = this.session.subscribe((event: any) => {
      if (event.type === "message_update") {
        if (event.assistantMessageEvent?.delta) progress();
      } else if (event.type === "tool_execution_start") {
        tools.add(event.toolCallId);
        calls.set(event.toolCallId, JSON.stringify([event.toolName, event.args]));
        progress();
      } else if (event.type === "tool_execution_end") {
        tools.delete(event.toolCallId);
        const call = calls.get(event.toolCallId);
        calls.delete(event.toolCallId);
        progress();
        if (call === undefined) return;
        const signature = createHash("sha256").update(JSON.stringify([call, event.result])).digest("hex");
        repeats = signature === lastResult ? repeats + 1 : 1;
        lastResult = signature;
        resultHistory.push(signature);
        if (resultHistory.length > 40) resultHistory.shift();
        if (repeats >= 5) stop("the same tool call returned the same result five times without progress");
        else for (let period = 2; period <= 8; period++) {
          const length = period * 5;
          if (resultHistory.length < length) continue;
          const start = resultHistory.length - length;
          if (resultHistory.slice(start + period).every((value, i) => value === resultHistory[start + i % period])) {
            stop(`the same ${period}-call tool cycle returned unchanged results five times without progress`);
            break;
          }
        }
      } else if (event.type === "auto_retry_start") {
        progress();
        // The SDK installs the retry AbortController after emitting this event.
        if (++retries > 3) queueMicrotask(() => stop("the endpoint failed repeatedly (three retries exhausted)"));
      } else if (["message_start", "message_end", "turn_start", "compaction_start", "compaction_end"].includes(event.type)) {
        progress();
      }
    });
    const timer = stallMs > 0 ? setInterval(() => {
      // A tool can legitimately take minutes without streaming. Its own timeout
      // owns that deadline; this watchdog bounds silence from the model only.
      if (tools.size || stopped || this.cancelled) return;
      const quiet = Date.now() - lastProgress;
      if (quiet >= stallMs) stop(`no model progress for ${Math.round(stallMs / 1000)}s (--stall)`);
      else if (!warned && quiet >= Math.min(30_000, stallMs / 2)) {
        warned = true;
        notify(`waiting for the model (${Math.floor(quiet / 1000)}s without output; Ctrl+C to cancel)`);
      }
    }, Math.min(1000, Math.max(10, stallMs / 4))) : undefined;
    const deadline = this.options.timeoutMs ? setTimeout(() => stop(`turn exceeded ${this.options.timeoutMs! / 1000}s (--timeout)`), this.options.timeoutMs) : undefined;
    try {
      await run();
      if (this.session.messages.at(-1)?.role === "assistant" && (this.session.messages.at(-1) as any).stopReason === "length") {
        this.stopError = "The model reached its output limit; this turn is incomplete. Ask it to continue.";
      }
    } catch (error) {
      this.stopError = error instanceof Error ? error.message : String(error);
    } finally {
      clearInterval(timer);
      clearTimeout(deadline);
      detach();
      this.progressHook = undefined;
      this.running = false;
      if (stopped || this.cancelled) this.stopError = stopped ?? "Turn cancelled";
    }
  }

  async compact(instructions?: string): ReturnType<AgentSession["compact"]> {
    return this.session.compact(instructions);
  }

  steer(text: string, images?: Parameters<AgentSession["steer"]>[1]): ReturnType<AgentSession["steer"]> { return this.session.steer(text, images); }
  followUp(text: string, images?: Parameters<AgentSession["followUp"]>[1]): ReturnType<AgentSession["followUp"]> { return this.session.followUp(text, images); }

  getUserMessagesForForking(): ReturnType<AgentSession["getUserMessagesForForking"]> {
    return this.session.getUserMessagesForForking();
  }

  getSessionStats(): ReturnType<AgentSession["getSessionStats"]> {
    return this.session.getSessionStats();
  }

  navigateTree(...args: Parameters<AgentSession["navigateTree"]>): ReturnType<AgentSession["navigateTree"]> {
    return this.session.navigateTree(...args);
  }

  subscribe(listener: (event: any) => void) {
    this.progressListeners.add(listener);
    const detach = this.session.subscribe(listener);
    return () => { this.progressListeners.delete(listener); detach(); };
  }

  async abort(): Promise<void> {
    this.userCancelled = true;
    return this.abortForHandoff();
  }

  /** Internal phase cutoff; must never erase a concurrent user cancellation. */
  async abortForHandoff(): Promise<void> {
    this.cancelled = true;
    this.session.abortCompaction();
    return this.session.abort();
  }

  async setModel(model: Parameters<AgentSession["setModel"]>[0]): Promise<void> {
    return this.session.setModel(model);
  }

  setActiveToolsByName(toolNames: string[]): void {
    this.session.setActiveToolsByName(toolNames);
  }

  getActiveToolNames(): string[] {
    return this.session.getActiveToolNames();
  }

  get agent() {
    return this.session.agent;
  }

  get model(): any {
    return this.session.model;
  }

  get messages() {
    return this.session.agent.state.messages;
  }

  dispose() {
    return this.session.dispose();
  }
}
