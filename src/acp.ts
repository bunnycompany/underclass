/**
 * ACP v1 stdio server so editors (T3 Code, Zed, …) can spawn under the same
 * way they spawn Grok: `under agent stdio`.
 *
 * Stdout is NDJSON JSON-RPC only. Everything else goes to stderr.
 */
import { createInterface } from "node:readline";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  bareModelId,
  checkEndpoint,
  pickModelSpec,
  piAgentDir,
  underDir,
  writeModelsJson,
  type UnderOptions,
} from "./config.js";
import { loadPreferences } from "./preferences.js";
import { ident, isUnderscoreMode } from "./identity.js";
import { operatingContextPrompt } from "./operating-context.js";
import { withModelProtocolGuard } from "./model-protocol.js";
import { withoutCacheWarming } from "./sdk-settings.js";

const VERSION = "0.0.1-alpha.2";
const PROTOCOL_VERSION = 1;

export function wantsAcpStdio(args: string[]): boolean {
  const valueFlags = new Set([
    "--permission-mode", "-m", "--model", "--provider", "--base-url",
    "--api-key", "--tier", "--tools", "--timeout", "--agent-profile",
  ]);
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (valueFlags.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    positional.push(a);
  }
  return positional[0] === "agent" && positional.includes("stdio");
}

type JsonRpc = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: any;
  result?: unknown;
  error?: unknown;
};

type LiveSession = {
  id: string;
  cwd: string;
  prompt: (text: string) => Promise<void>;
  abort: () => Promise<void>;
  setModel?: (model: any) => Promise<void>;
  modelId: string;
  available: { modelId: string; name: string }[];
  unsubscribe?: () => void;
};

function send(msg: object): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function ok(id: string | number | null | undefined, result: unknown): void {
  if (id === undefined || id === null) return;
  send({ jsonrpc: "2.0", id, result });
}

function fail(id: string | number | null | undefined, code: number, message: string): void {
  if (id === undefined || id === null) return;
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function promptText(prompt: unknown): string {
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return "";
  return prompt
    .map((p) => {
      if (typeof p === "string") return p;
      if (p && typeof p === "object") {
        if (typeof p.text === "string") return p.text;
        if (p.type === "text" && typeof p.content === "string") return p.content;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function invokedAsFree(): boolean {
  if (process.env.UNDER_FREE === "1") return true;
  if (process.argv.includes("--free")) return true;
  return isUnderscoreMode();
}

async function applyFree(opts: UnderOptions, preferModel?: string): Promise<UnderOptions> {
  const { freeModels, pickFreeModel, OPENROUTER_BASE } = await import("./free-models.js");
  const { savedApiKey } = await import("./login.js");
  opts.apiKey ??= process.env.OPENROUTER_API_KEY ?? savedApiKey("openrouter");
  if (!opts.apiKey) {
    throw new Error("under --free: no OpenRouter key (run: under login openrouter)");
  }
  const { models } = await freeModels();
  const prefer = preferModel ? [bareModelId(preferModel)] : [];
  const chosen = pickFreeModel(models, prefer, opts.apiKey);
  if (!chosen) {
    throw new Error("under --free: no healthy free tool-capable model right now");
  }
  opts.baseUrl = OPENROUTER_BASE;
  opts.provider = "custom";
  opts.model = `custom/${chosen.id}`;
  process.stderr.write(`${ident().tag} → ${chosen.id}\n`);
  return opts;
}

async function bootLiveSession(
  cwd: string,
  onUpdate: (update: object) => void,
  flags: { free?: boolean; preferModel?: string } = {},
): Promise<LiveSession> {
  let opts: UnderOptions = {};
  if (flags.preferModel) opts.model = flags.preferModel;
  if (flags.free) opts = await applyFree(opts, flags.preferModel);
  const { modelsPath, authPath, liveProviders, providerBaseUrls } = await writeModelsJson(opts);
  const rt = await loadRuntime();
  const modelRuntime = await rt.ModelRuntime.create({ modelsPath, authPath });
  withModelProtocolGuard(modelRuntime);
  const spec = pickModelSpec(opts, liveProviders, (p) => modelRuntime.getModels(p));

  const available: { modelId: string; name: string }[] = [];
  for (const provider of liveProviders) {
    for (const m of modelRuntime.getModels(provider)) {
      available.push({ modelId: `${provider}/${m.id}`, name: `${provider}/${m.id}` });
    }
  }

  if ("error" in spec) {
    const id = randomUUID();
    return {
      id,
      cwd,
      modelId: available[0]?.modelId ?? "under",
      available: available.length ? available : [{ modelId: "under", name: "under (no endpoint)" }],
      prompt: async () => {
        throw new Error(spec.error);
      },
      abort: async () => {},
    };
  }

  const model = modelRuntime.getModel(spec.provider, spec.modelId);
  if (!model) throw new Error(`model ${spec.provider}/${spec.modelId} not found`);
  const endpointError = await checkEndpoint(providerBaseUrls[spec.provider] ?? "");
  if (endpointError) throw new Error(endpointError);

  mkdirSync(join(underDir(), "sessions"), { recursive: true, mode: 0o700 });
  const sessionManager = rt.SessionManager.create(cwd, join(underDir(), "sessions"));
  const id: string = String(sessionManager.getSessionId());

  const customTools: any[] = [
    rt.withReadPathRecovery(rt.createReadToolDefinition(cwd), cwd),
    rt.repoSearchTool,
    rt.hashEditTool,
    rt.batchEditTool,
    rt.lineAnchoredEditTool,
    rt.classTool,
  ];
  const toolNames = [
    "read", "bash", "edit", "write", "grep", "find", "ls",
    "repo_search", "hash_edit", "batch_edit", "line_anchored_edit", "class",
  ];
  const preferences = loadPreferences(cwd);
  const settingsManager = withoutCacheWarming(rt.SettingsManager.create(cwd, piAgentDir()));
  const appendSystemPrompt = [operatingContextPrompt({ cwd, platform: process.platform, tools: toolNames, priorMessages: 0 }), ...(preferences ? [preferences] : [])];
  const resourceLoader = appendSystemPrompt.length
    ? new rt.DefaultResourceLoader({ cwd, agentDir: piAgentDir(), settingsManager, appendSystemPrompt })
    : undefined;
  if (resourceLoader) await resourceLoader.reload();

  const { session: base } = await rt.createAgentSession({
    cwd,
    agentDir: piAgentDir(),
    model,
    modelRuntime,
    sessionManager,
    settingsManager,
    tools: toolNames,
    customTools,
    ...(resourceLoader ? { resourceLoader } : {}),
  });
  const session = new rt.AutoCompactingSession(base);
  const modelId = `${spec.provider}/${spec.modelId}`;

  const unsubscribe = base.subscribe((event: any) => {
    if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta") {
      onUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: event.assistantMessageEvent.delta },
      });
    } else if (event.type === "tool_execution_start") {
      onUpdate({
        sessionUpdate: "tool_call",
        toolCallId: event.toolCallId ?? event.toolName ?? randomUUID(),
        title: event.toolName ?? "tool",
        status: "in_progress",
        kind: "other",
      });
    } else if (event.type === "tool_execution_end") {
      onUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: event.toolCallId ?? event.toolName ?? "tool",
        status: event.isError ? "failed" : "completed",
      });
    }
  });

  return {
    id,
    cwd,
    modelId,
    available: available.length ? available : [{ modelId, name: modelId }],
    prompt: (text) => session.prompt(text),
    abort: () => session.abort(),
    setModel: (m) => session.setModel(m),
    unsubscribe,
  };
}

async function loadRuntime() {
  const [sdk, repoSearch, hashEdit, batchEdit, lineAnchored, classTool, agentLoop, recoveryRead] = await Promise.all([
    import("@earendil-works/pi-coding-agent"),
    import("./tools/repo-search.js"),
    import("./hash-edit.js"),
    import("./tools/batch-edit.js"),
    import("./tools/line-anchored-edit.js"),
    import("./tools/class.js"),
    import("./agent-loop.js"),
    import("./tools/recovery-read.js"),
  ]);
  return {
    createAgentSession: sdk.createAgentSession,
    createReadToolDefinition: sdk.createReadToolDefinition,
    DefaultResourceLoader: sdk.DefaultResourceLoader,
    ModelRuntime: sdk.ModelRuntime,
    SessionManager: sdk.SessionManager,
    SettingsManager: sdk.SettingsManager,
    repoSearchTool: repoSearch.repoSearchTool,
    hashEditTool: hashEdit.hashEditTool,
    batchEditTool: batchEdit.batchEditTool,
    lineAnchoredEditTool: lineAnchored.lineAnchoredEditTool,
    classTool: classTool.classTool,
    AutoCompactingSession: agentLoop.AutoCompactingSession,
    withReadPathRecovery: recoveryRead.withReadPathRecovery,
  };
}

export async function runAcpStdio(_opts: { alwaysApprove?: boolean } = {}): Promise<number> {
  // ACP owns stdout. under's usual console.log would break the handshake.
  console.log = (...a: unknown[]) => {
    process.stderr.write(a.map(String).join(" ") + "\n");
  };

  const wantFree = invokedAsFree();
  const sessions = new Map<string, LiveSession>();
  const pending = new Map<string, { cwd: string; preferModel?: string; live?: Promise<LiveSession> }>();

  const handle = async (msg: JsonRpc): Promise<void> => {
    const { id, method, params } = msg;
    if (!method) return;
    try {
      switch (method) {
        case "initialize":
          ok(id, {
            protocolVersion: PROTOCOL_VERSION,
            agentCapabilities: {
              loadSession: false,
              promptCapabilities: { image: false, audio: false, embeddedContext: true },
              mcpCapabilities: { http: false, sse: false },
            },
            authMethods: [
              {
                id: "cached_token",
                name: "under",
                description: "Use under's configured local or --free endpoint",
              },
            ],
            agentInfo: { name: ident().name, title: ident().name, version: VERSION },
            _meta: { agentVersion: VERSION, defaultAuthMethodId: "cached_token" },
          });
          return;
        case "authenticate":
          ok(id, {});
          return;
        case "session/new": {
          const cwd = typeof params?.cwd === "string" && params.cwd ? params.cwd : process.cwd();
          const sessionId: string = randomUUID();
          pending.set(sessionId, { cwd });
          ok(id, {
            sessionId,
            models: {
              currentModelId: "under",
              availableModels: [
                { modelId: ident().name, name: ident().name },
                { modelId: "minimax-m3", name: "minimax-m3" },
              ],
            },
          });
          return;
        }
        case "session/set_model": {
          const sid = params?.sessionId as string | undefined;
          const slot = sid ? pending.get(sid) : undefined;
          if (slot && typeof params?.modelId === "string") slot.preferModel = params.modelId;
          ok(id, {});
          return;
        }
        case "session/prompt": {
          const sid = params?.sessionId as string | undefined;
          const slot = sid ? pending.get(sid) : undefined;
          if (!slot || !sid) {
            fail(id, -32001, "unknown session");
            return;
          }
          if (!slot.live) {
            slot.live = bootLiveSession(
              slot.cwd,
              (update) => {
                send({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: { sessionId: sid, update },
                });
              },
              { free: wantFree, preferModel: slot.preferModel },
            );
          }
          const text = promptText(params?.prompt);
          try {
            const live = await slot.live;
            sessions.set(sid, live);
            await live.prompt(text);
            ok(id, { stopReason: "end_turn" });
          } catch (err) {
            fail(id, -32002, err instanceof Error ? err.message : String(err));
          }
          return;
        }
        case "session/cancel": {
          const sid = params?.sessionId as string | undefined;
          const slot = sid ? pending.get(sid) : undefined;
          const live = sid ? sessions.get(sid) : undefined;
          const pendingLive = slot?.live;
          await (live ?? (pendingLive ? await pendingLive.catch(() => null) : null))?.abort();
          ok(id, {});
          return;
        }
        case "shutdown":
          ok(id, {});
          process.exit(0);
          return;
        default:
          if (id !== undefined && id !== null) fail(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      fail(id, -32000, err instanceof Error ? err.message : String(err));
    }
  };

  const rl = createInterface({ input: process.stdin, terminal: false });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let msg: JsonRpc;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      process.stderr.write(`under acp: bad json: ${trimmed.slice(0, 120)}\n`);
      continue;
    }
    await handle(msg);
  }
  return 0;
}
