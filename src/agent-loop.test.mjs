import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutoCompactingSession, withBashTimeout } from '../dist/agent-loop.js';
import { Display, attachDisplay } from '../dist/display.js';
import { buildRecoveryEvidence, promptTaskRepairWithEvidence, retryAfterConnectionFailure } from '../dist/tools/recovery-context.js';
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, defineTool, createBashToolDefinition, createReadToolDefinition } from '@earendil-works/pi-coding-agent';
import { withReadPathRecovery } from '../dist/tools/recovery-read.js';
import { createFanOutTool } from '../dist/tools/fan-out-tool.js';
import { Type } from 'typebox';
import { createServer } from 'node:http';
import { withPromptProgress } from '../dist/prompt-progress.js';
import { classTool } from '../dist/tools/class.js';
import { repoSearchTool } from '../dist/tools/repo-search.js';
import { createInvestigationBudget, createToolBatchBudget } from '../dist/tools/investigation-budget.js';
import { sdkDependency } from './test-support/sdk-dependency.mjs';
import { withoutCacheWarming } from '../dist/sdk-settings.js';

test('real SDK: follow-up sent while streaming runs after the current task, once', { timeout: 5000 }, async (t) => {
  let finishCurrent;
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const { session, requests } = await harness(t, ({ n, finish }) => {
    if (n === 1) { finishCurrent = finish; started(); }
    else finish({ content: [{ type: 'text', text: 'Follow-up completed.' }] });
  });
  const running = session.prompt('original task');
  await ready;
  assert.equal(session.isBusy, true);
  assert.equal(await session.followUp('follow-up while busy'), 'queued');
  finishCurrent({ content: [{ type: 'text', text: 'Original completed.' }] });
  await running;
  assert.equal(requests.length, 2);
  const users = session.messages.filter((m) => m.role === 'user');
  assert.equal(users.length, 2);
  assert.equal(users[1].content[0].text, 'follow-up while busy');
  assert.equal(session.errorMessage, undefined);
});

test('real SDK: repair budget preserves both edits in the final batch', { timeout: 5000 }, async (t) => {
  let calls = 0;
  const tool = defineTool({ name: 'edit', label: 'Edit', description: 'Edit fixture', parameters: Type.Object({}),
    execute: async (_id, _args, signal) => {
      assert.equal(signal?.aborted, false);
      return { content: [{ type: 'text', text: `edited ${++calls}` }] };
    } });
  const { session } = await harness(t, ({ finish }) => finish({ stopReason: 'toolUse', content: [
    { type: 'toolCall', id: 'edit-a', name: 'edit', arguments: {} },
    { type: 'toolCall', id: 'edit-b', name: 'edit', arguments: {} },
  ] }), { tools: ['edit'], customTools: [tool] });
  const budget = createToolBatchBudget(2);
  const unsubscribe = session.subscribe((event) => { if (budget.observe(event)) void session.abortForHandoff(); });
  await session.prompt('repair');
  unsubscribe();
  assert.equal(calls, 2);
  const results = session.messages.filter((m) => m.role === 'toolResult');
  assert.equal(results.length, 2);
  assert.ok(results.every((m) => !m.isError));
  assert.equal(session.cancelledByUser, false);
  assert.equal(session.interrupted, true);
});

test('real SDK: investigation handoff retains the entire read batch', { timeout: 5000 }, async (t) => {
  let calls = 0;
  const tool = defineTool({ name: 'read', label: 'Read', description: 'Read fixture', parameters: Type.Object({}),
    execute: async (_id, _args, signal) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(signal?.aborted, false);
      return { content: [{ type: 'text', text: `source ${++calls}` }] };
    } });
  const { session, requests } = await harness(t, ({ n, finish }) => finish(n === 1
    ? { stopReason: 'toolUse', content: Array.from({ length: 10 }, (_, i) =>
      ({ type: 'toolCall', id: `read-${i}`, name: 'read', arguments: {} })) }
    : { content: [{ type: 'text', text: 'Repair ready.' }] }), { tools: ['read'], customTools: [tool] });
  const budget = createInvestigationBudget(2);
  let handedOff = false;
  const unsubscribe = session.subscribe((event) => {
    if (!handedOff && budget.observe(event)) { handedOff = true; void session.abortForHandoff(); }
  });
  await session.prompt('investigate');
  unsubscribe();
  assert.equal(handedOff, true);
  assert.equal(calls, 10);
  assert.equal(budget.completed, 10);
  const results = session.messages.filter((m) => m.role === 'toolResult');
  assert.equal(results.length, 10);
  assert.ok(results.every((m) => !m.isError));
  await session.prompt('repair using the collected evidence');
  assert.equal(session.errorMessage, undefined);
  assert.equal(requests.at(-1).messages.filter((m) => m.role === 'toolResult').length, 10);
});

const { createAssistantMessageEventStream } = await import(sdkDependency('utils/event-stream.js'));
const { streamSimple: realStream } = await import(sdkDependency('api/openai-completions.js'));
const { lazyStream } = await import(sdkDependency('api/lazy.js'));

test('SDK defaults retain explicit tools and compaction without background cache warming', { timeout: 5000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'under-sdk-defaults-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network request'); });
  const settings = SettingsManager.inMemory({ cacheWarming: 'idle' });
  const saved = settings.getGlobalSettings();
  withoutCacheWarming(settings);
  await settings.reload();
  assert.equal(settings.getCacheWarmingMode(), 'off');
  assert.deepEqual(settings.getGlobalSettings(), saved);
  assert.deepEqual(settings.getCompactionSettings(), { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 });
  const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager: settings, systemPrompt: 'fixture-system-prompt' });
  await loader.reload();
  const model = { id: 'fixture', name: 'fixture', api: 'openai-completions', provider: 'custom',
    baseUrl: 'http://unused.invalid', reasoning: false, input: ['text'], contextWindow: 131072, maxTokens: 8192,
    promptCache: { short: 11 }, cost: { input: 10, output: 10, cacheRead: 1, cacheWrite: 10 } };
  const tools = ['read', 'bash', 'edit', 'write', 'fixture'];
  const customTool = defineTool({ name: 'fixture', label: 'Fixture', description: 'Fixture', parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'fixture' }] }) });
  const stream = createAssistantMessageEventStream();
  let calls = 0, requested;
  const started = new Promise((resolve) => { requested = resolve; });
  const runtime = { getModel: () => model, hasConfiguredAuth: () => true,
    streamSimple() { calls++; requested(); return stream; } };
  const { session } = await createAgentSession({ cwd, agentDir: cwd, model, modelRuntime: runtime,
    settingsManager: settings, sessionManager: SessionManager.inMemory(cwd), resourceLoader: loader,
    tools, customTools: [customTool] });
  t.after(() => session.dispose());
  assert.deepEqual(session.getActiveToolNames().sort(), [...tools].sort());
  assert.ok(session.getAllTools().every(({ name }) => !/^(?:codemode|tool_search|mcp__)/.test(name)));
  assert.equal(session.autoCompactionEnabled, true);
  assert.match(session.systemPrompt, /fixture-system-prompt/);
  assert.equal(calls, 0);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const running = session.prompt('fixture');
  await started;
  assert.deepEqual(session.cacheWarmingStatus, { state: 'inactive', reason: 'cache warming disabled' });
  t.mock.timers.tick(60_000);
  await new Promise(setImmediate);
  assert.equal(calls, 1, 'advancing beyond the cache TTL must not replay the request');
  const message = { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop',
    api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
    usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  stream.push({ type: 'done', reason: 'stop', message });
  await running;
  assert.equal(calls, 1);
  assert.deepEqual(settings.getGlobalSettings(), saved);
});

async function harness(t, reply, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'under-turn-test-'));
  const requests = [];
  const model = { id: 'test', name: 'test', api: 'openai-completions', provider: 'custom', baseUrl: options.baseUrl ?? 'http://unused.invalid',
    reasoning: false, input: ['text', 'image'], contextWindow: 131072, maxTokens: 8192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const runtime = {
    getModel: () => model,
    hasConfiguredAuth: () => true, isUsingOAuth: () => false,
    checkAuth: async () => ({ apiKey: 'test' }), getAuth: async () => ({ auth: { apiKey: 'test' } }),
    streamSimple(_model, context, opts) {
      requests.push(context);
      const stream = createAssistantMessageEventStream();
      const message = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: 'stop', usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      const finish = (result) => {
        Object.assign(message, result);
        stream.push(message.stopReason === 'error' || message.stopReason === 'aborted'
          ? { type: 'error', reason: message.stopReason, error: message }
          : { type: 'done', reason: message.stopReason, message });
      };
      opts.signal?.addEventListener('abort', () => finish({ stopReason: 'aborted', errorMessage: 'cancelled' }), { once: true });
      setImmediate(() => {
        if (opts.signal?.aborted) { finish({ stopReason: 'aborted', errorMessage: 'cancelled' }); return; }
        stream.push({ type: 'start', partial: message });
        reply({ n: requests.length, context, finish, stream, message });
      });
      return stream;
    },
  };
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 3, baseDelayMs: 5 } });
  const cwd = options.cwd ?? dir;
  const { session: base } = await createAgentSession({ cwd, agentDir: dir, model, modelRuntime: runtime,
    sessionManager: SessionManager.inMemory(cwd), settingsManager: settings, tools: options.tools ?? [], customTools: options.customTools ?? [] });
  const notices = [];
  const session = new AutoCompactingSession(base, { stallMs: 200, notify: (s) => notices.push(s), ...options });
  t.after(async () => { session.dispose(); await rm(dir, { recursive: true, force: true }); });
  return { session, base, notices, requests, runtime };
}

test('real SDK wire: advancing prefill survives the silence limit; duplicate progress still stalls', { timeout: 8000 }, async (t) => {
  const bodies = [];
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    bodies.push(JSON.parse(body));
    const advancing = bodies.length === 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = (extra) => res.write(`data: ${JSON.stringify({ id: 'probe', object: 'chat.completion.chunk',
      created: 0, model: 'test', choices: [{ index: 0, delta: {}, finish_reason: null }], ...extra })}\n\n`);
    emit({});
    let n = 0;
    const timer = setInterval(() => {
      n++;
      res.write(': heartbeat\n\n');
      emit({ prompt_progress: { processed: advancing ? n * 10 : 10, total: 100, cache: 0, time_ms: n * 50 } });
      if (advancing && n === 6) {
        emit({ choices: [{ index: 0, delta: { content: 'Ready Ω.' }, finish_reason: null }] });
        emit({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103 } });
        res.end('data: [DONE]\n\n');
        clearInterval(timer);
      }
    }, 50);
    res.on('close', () => clearInterval(timer));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { session, runtime } = await harness(t, () => {}, { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, stallMs: 180 });
  runtime.streamSimple = (model, context, opts) => lazyStream(model, async () => realStream(model, context, { ...opts, apiKey: 'test' }));
  const health = [];
  withPromptProgress(runtime, ['custom/test'], (p) => session.reportPromptProgress(p), { onStreamHealth: (h) => health.push(h) });
  const progress = [];
  session.subscribe((e) => { if (e.type === 'prompt_progress') progress.push(e.processed); });
  await session.prompt('answer');
  assert.equal(session.errorMessage, undefined);
  assert.equal(session.messages.at(-1).content[0].text, 'Ready Ω.');
  assert.deepEqual(progress, [10, 20, 30, 40, 50, 60]);
  assert.equal(bodies[0].return_progress, true);
  assert.equal(session.messages.at(-1).usage.input, 100);
  assert.equal(health.length, 1);
  assert.equal(health[0].doneSeen, true);
  assert.equal(health[0].finishSeen, true);
  assert.equal(health[0].contentCharacters, 'Ready Ω.'.length);
  await session.prompt('stale progress');
  assert.match(session.errorMessage, /no model progress/);
  assert.equal(progress.at(-1), 10);
  assert.equal(progress.filter((p) => p === 10).length, 2, 'duplicate events cannot refresh the watchdog');
  assert.equal(health.length, 2);
  assert.equal(health[1].end, 'aborted');
  assert.equal(health[1].doneSeen, false);
  assert.equal(health[1].contentCharacters, 0);
});

for (const mode of ['missing-finish', 'provider-error']) {
  test(`real SDK wire: stream diagnostics identify ${mode} without hiding the failure`, { timeout: 5000 }, async (t) => {
    const server = createServer(async (req, res) => {
      for await (const _chunk of req) { /* consume request */ }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const value = mode === 'provider-error' ? { error: { message: 'fixture provider failed', type: 'server_error' } }
        : { id: 'fixture', choices: [{ index: 0, delta: { content: 'partial Ω' }, finish_reason: null }] };
      res.end(`data: ${JSON.stringify(value)}\n\n`);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const { session, runtime } = await harness(t, () => {}, { baseUrl: `http://127.0.0.1:${server.address().port}/v1` });
    runtime.streamSimple = (model, context, opts) => lazyStream(model, async () => realStream(model, context, { ...opts, apiKey: 'test' }));
    const health = [];
    withPromptProgress(runtime, ['custom/test'], (p) => session.reportPromptProgress(p), { onStreamHealth: (h) => health.push(h) });
    await session.prompt('inspect stream');
    assert.match(session.errorMessage, mode === 'missing-finish' ? /without finish_reason/ : /fixture provider failed/);
    assert.doesNotMatch(session.errorMessage, /no model progress/);
    assert.equal(health.length, mode === 'missing-finish' ? 4 : 1, 'truncated transport retains the SDK bounded retry policy');
    assert.equal(new Set(health.map((h) => h.requestId)).size, health.length);
    for (const h of health) {
      assert.equal(h.finishSeen, false);
      assert.equal(h.doneSeen, false);
      assert.equal(h.errorSeen, mode === 'provider-error');
      assert.equal(h.contentCharacters, mode === 'missing-finish' ? 'partial Ω'.length : 0);
    }
  });
}

test('real SDK wrapper: bounded repair branches without losing the original task', { timeout: 5000 }, async (t) => {
  const task = 'Fix empty input while preserving stable ordering. Exact acceptance criterion: Ω.';
  const { session, requests } = await harness(t, ({ n, finish }) => finish({ content: [
    { type: 'text', text: n === 1 ? 'abandoned investigation noise' : 'repair response' },
  ] }));
  await session.prompt(task);
  const restarted = await promptTaskRepairWithEvidence(session, task, 'file.py:12 verified source', 'repair now');
  assert.equal(restarted, true);
  const context = JSON.stringify(requests.at(-1).messages);
  assert.ok(context.includes(task));
  assert.match(context, /file.py:12 verified source/);
  assert.doesNotMatch(context, /abandoned investigation noise/);
  assert.equal(requests.length, 2);
  assert.equal(session.messages.filter((m) => m.role === 'assistant').length, 1);
  assert.equal(session.getSessionStats().tokens.input, 20, 'abandoned branch usage must still count');
  assert.equal(session.getSessionStats().tokens.output, 20, 'recovery must not hide spent output tokens');
});

test('real SDK wrapper: exhausted connection retries can recover with task and evidence on the same model', { timeout: 5000 }, async (t) => {
  const read = defineTool({ name: 'read', label: 'Read', description: 'Test source', parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'verified implementation excerpt' }] }) });
  const task = 'Fix the test source without changing public behavior.';
  const { session, requests } = await harness(t, ({ n, finish }) => finish(n === 1
    ? { stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'read-1', name: 'read', arguments: {} }] }
    : n <= 5 ? { stopReason: 'error', errorMessage: 'Connection error.' }
    : { content: [{ type: 'text', text: 'Recovered.' }] }), { tools: ['read'], customTools: [read] });
  await session.prompt(task);
  assert.match(session.errorMessage, /Connection error/);
  assert.match(buildRecoveryEvidence(session.messages), /verified implementation excerpt/);
  assert.equal(await retryAfterConnectionFailure(session, task, session.errorMessage, (e) => /connection/i.test(e)), true);
  assert.equal(session.errorMessage, undefined);
  const context = JSON.stringify(requests.at(-1).messages);
  assert.ok(context.includes(task));
  assert.match(context, /verified implementation excerpt/);
  assert.equal(requests.length, 6);
  assert.equal(session.model.id, 'test');
});

test('real SDK: a silent stream is aborted and a subsequent prompt still works', { timeout: 5000 }, async (t) => {
  const { session, notices } = await harness(t, ({ n, finish }) => {
    if (n > 1) finish({ content: [{ type: 'text', text: 'Recovered.' }] });
  });
  await session.prompt('hello');
  assert.match(session.errorMessage, /no model progress/);
  assert.equal(session.isBusy, false);
  assert.ok(notices.some((s) => /waiting for the model/.test(s)));
  await session.prompt('try again');
  assert.equal(session.errorMessage, undefined);
  assert.equal(session.messages.at(-1).content[0].text, 'Recovered.');
});

test('real SDK: connection failure retries the same request with visible status, no duplicate user prompt', { timeout: 5000 }, async (t) => {
  const { session, base, requests } = await harness(t, ({ n, finish }) => finish(n === 1
    ? { stopReason: 'error', errorMessage: 'Connection error.' }
    : { content: [{ type: 'text', text: 'Recovered answer.' }] }));
  const output = [];
  const display = new Display({ write(s) { output.push(s); }, isTTY: false }, { ansi: false, unicode: true, ticker: false });
  const detach = attachDisplay(base, display); t.after(detach);
  await session.prompt('hello');
  assert.equal(session.errorMessage, undefined);
  assert.equal(requests.length, 2);
  assert.equal(session.messages.filter((m) => m.role === 'user').length, 1);
  assert.match(output.join(''), /retry 1\/3/);
  assert.match(output.join(''), /responding with test/);
  assert.equal(output.join('').split('Recovered answer.').length - 1, 1);
});

test('real SDK: Ctrl+C during retry backoff cancels without another request', { timeout: 5000 }, async (t) => {
  const { session, base, requests } = await harness(t, ({ finish }) => finish({ stopReason: 'error', errorMessage: 'Connection error.' }));
  const detach = base.subscribe((event) => {
    if (event.type === 'auto_retry_start') queueMicrotask(() => session.abort());
  }); t.after(detach);
  await session.prompt('hello');
  assert.equal(requests.length, 1);
  assert.equal(session.errorMessage, 'Turn cancelled');
  assert.equal(session.cancelledByUser, true);
});

test('real SDK: a user cancellation remains authoritative after a handoff stop', { timeout: 5000 }, async (t) => {
  const { session } = await harness(t, () => {});
  const detach = session.subscribe((event) => {
    if (event.type === 'message_start') {
      void session.abortForHandoff();
      void session.abort();
      void session.abortForHandoff();
    }
  });
  await session.prompt('cancel');
  detach();
  assert.equal(session.cancelledByUser, true);
  assert.equal(session.interrupted, true);
  assert.equal(session.errorMessage, 'Turn cancelled');
});

test('real SDK: identical tool/result loop stops after five calls', { timeout: 5000 }, async (t) => {
  let calls = 0;
  const tool = defineTool({ name: 'probe', label: 'Probe', description: 'Read test data', parameters: Type.Object({}),
    execute: async () => { calls++; return { content: [{ type: 'text', text: 'unchanged' }] }; } });
  const { session } = await harness(t, ({ n, finish }) => finish(n > 8 ? { content: [{ type: 'text', text: 'test cap' }] } : { stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: `call-${n}`, name: 'probe', arguments: {} }] }), { tools: ['probe'], customTools: [tool] });
  const events = [];
  session.subscribe((event) => { if (event.type.startsWith('tool_execution')) events.push(event); });
  await session.prompt('inspect');
  assert.equal(calls, 5, JSON.stringify(events.slice(0, 2)));
  assert.match(session.errorMessage, /same result five times/);
});

test('real SDK: alternating unchanged tool calls stop after five cycles', { timeout: 5000 }, async (t) => {
  let calls = 0;
  const tool = defineTool({ name: 'probe', label: 'Probe', description: 'Read test data', parameters: Type.Object({ path: Type.String() }),
    execute: async (_id, args) => { calls++; return { content: [{ type: 'text', text: `unchanged ${args.path}` }] }; } });
  const { session } = await harness(t, ({ n, finish }) => finish(n > 12
    ? { content: [{ type: 'text', text: 'test cap' }] }
    : { stopReason: 'toolUse', content: [{ type: 'toolCall', id: `call-${n}`, name: 'probe', arguments: { path: n % 2 ? 'a' : 'b' } }] }),
  { tools: ['probe'], customTools: [tool] });
  await session.prompt('inspect');
  assert.equal(calls, 10);
  assert.match(session.errorMessage, /tool cycle.*five times/);
});

test('real SDK: revisiting the same tools with changing results is not a loop', { timeout: 5000 }, async (t) => {
  let calls = 0;
  const tool = defineTool({ name: 'probe', label: 'Probe', description: 'Read test data', parameters: Type.Object({ path: Type.String() }),
    execute: async () => ({ content: [{ type: 'text', text: `revision ${++calls}` }] }) });
  const { session } = await harness(t, ({ n, finish }) => finish(n > 12
    ? { content: [{ type: 'text', text: 'Done.' }] }
    : { stopReason: 'toolUse', content: [{ type: 'toolCall', id: `call-${n}`, name: 'probe', arguments: { path: n % 2 ? 'a' : 'b' } }] }),
  { tools: ['probe'], customTools: [tool] });
  await session.prompt('inspect');
  assert.equal(calls, 12);
  assert.equal(session.errorMessage, undefined);
});

for (const [tool, args, diagnosis] of [
  [classTool, { action: 'navigate' }, /requires `url`/],
  [repoSearchTool, { query: '' }, /non-empty.*query/],
]) test(`real SDK: ${tool.name} validation failures are errors, not successful results`, { timeout: 5000 }, async (t) => {
  const { session, requests } = await harness(t, ({ n, finish }) => finish(n === 1
    ? { stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'bad-call', name: tool.name, arguments: args }] }
    : { content: [{ type: 'text', text: 'Correcting the failed call.' }] }), { tools: [tool.name], customTools: [tool] });
  const events = [];
  session.subscribe((event) => { if (event.type === 'tool_execution_end') events.push(event); });
  await session.prompt('inspect');
  assert.equal(events.length, 1);
  assert.equal(events[0].isError, true);
  const result = requests[1].messages.find((m) => m.role === 'toolResult');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, diagnosis);
});

test('real SDK: missing-file recovery is an error and a corrected read succeeds', { timeout: 5000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'under-read-sdk-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, 'pkg'));
  await writeFile(join(cwd, 'pkg', 'source.py'), 'ANSWER = 42\n');
  const read = withReadPathRecovery(createReadToolDefinition(cwd), cwd);
  const { session, requests } = await harness(t, ({ n, finish }) => finish(n < 3
    ? { stopReason: 'toolUse', content: [{ type: 'toolCall', id: `read-${n}`, name: 'read',
      arguments: { path: n === 1 ? '/wrong/checkout/pkg/source.py' : 'pkg/source.py' } }] }
    : { content: [{ type: 'text', text: 'Read the discovered path.' }] }), { cwd, tools: ['read'], customTools: [read] });
  const events = [];
  session.subscribe((event) => { if (event.type === 'tool_execution_end') events.push(event); });
  await session.prompt('read source');
  assert.deepEqual(events.map((event) => event.isError), [true, false]);
  const missing = requests[1].messages.find((m) => m.role === 'toolResult');
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /Matching repository-relative path/);
  assert.match(missing.content[0].text, /pkg\/source\.py/);
  const corrected = requests[2].messages.filter((m) => m.role === 'toolResult').at(-1);
  assert.equal(corrected.isError, false);
  assert.match(corrected.content[0].text, /ANSWER = 42/);
  const evidence = buildRecoveryEvidence(session.messages);
  assert.match(evidence, /ANSWER = 42/);
  assert.doesNotMatch(evidence, /File not found|wrong\/checkout/);
});

test('real SDK: misspelled read offsets are errors and corrected offsets return the intended span', { timeout: 5000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'under-read-offset-sdk-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, 'source.py'), 'HEADER = 1\nTARGET = 42\n');
  const read = withReadPathRecovery(createReadToolDefinition(cwd), cwd);
  const { session, requests } = await harness(t, ({ n, finish }) => finish(n < 3
    ? { stopReason: 'toolUse', content: [{ type: 'toolCall', id: `read-${n}`, name: 'read',
      arguments: { path: 'source.py', limit: 1, ...(n === 1 ? { 'offset》': 2 } : { offset: 2 }) } }] }
    : { content: [{ type: 'text', text: 'Read the corrected span.' }] }), { cwd, tools: ['read'], customTools: [read] });
  const events = [];
  session.subscribe((event) => { if (event.type === 'tool_execution_end') events.push(event); });
  await session.prompt('read the second line');
  assert.deepEqual(events.map((event) => event.isError), [true, false]);
  const failed = requests[1].messages.find((m) => m.role === 'toolResult');
  assert.match(failed.content[0].text, /Unknown read argument/);
  assert.doesNotMatch(failed.content[0].text, /HEADER = 1/);
  const corrected = requests[2].messages.filter((m) => m.role === 'toolResult').at(-1);
  assert.equal(corrected.isError, false);
  assert.match(corrected.content[0].text, /TARGET = 42/);
  assert.doesNotMatch(buildRecoveryEvidence(session.messages), /Unknown read argument|HEADER = 1/);
});

test('real SDK: refused delegation is not successful work', { timeout: 5000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'under-refused-sdk-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const tool = createFanOutTool({ modelArgs: [], repoDir: cwd });
  const { session, requests } = await harness(t, ({ n, finish }) => finish(n === 1
    ? { stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'delegate', name: 'fan_out',
      arguments: { tasks: [{ branch: 'fan/example', prompt: 'Fix example.py' }] } }] }
    : { content: [{ type: 'text', text: 'Delegation did not run.' }] }), { tools: ['fan_out'], customTools: [tool] });
  const events = [];
  session.subscribe((event) => { if (event.type === 'tool_execution_end') events.push(event); });
  await session.prompt('delegate');
  assert.equal(events[0].isError, true);
  const result = requests[1].messages.find((m) => m.role === 'toolResult');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /fan-out.*(?:refused|could not complete)/);
});

for (const outcome of ['partial', 'empty', 'committed']) {
  test(`real SDK: delegation ${outcome} reports its actual outcome`, { timeout: 10000 }, async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), 'under-delegation-sdk-'));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'test');
    git('config', 'user.email', 'test@example.invalid');
    await writeFile(join(cwd, 'base.txt'), 'base\n');
    git('add', 'base.txt'); git('commit', '-m', 'base');
    const runner = { async run(task) {
      if (task.branch === 'fan/bad') throw new Error('child endpoint failed');
      if (outcome !== 'empty') await writeFile(join(task.cwd, 'repair.txt'), 'repair\n');
    } };
    const tool = createFanOutTool({ modelArgs: [], repoDir: cwd, runner });
    const tasks = [{ branch: 'fan/good', prompt: 'Write repair.txt' }];
    if (outcome === 'partial') tasks.push({ branch: 'fan/bad', prompt: 'Fix broken.txt' });
    const { session, requests } = await harness(t, ({ n, finish }) => finish(n === 1
      ? { stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'delegate', name: 'fan_out',
        arguments: { tasks, merge: outcome !== 'committed' } }] }
      : { content: [{ type: 'text', text: 'Reviewed delegation outcome.' }] }), { tools: ['fan_out'], customTools: [tool] });
    const events = [];
    session.subscribe((event) => { if (event.type === 'tool_execution_end') events.push(event); });
    await session.prompt('delegate');
    const failed = outcome !== 'committed';
    assert.equal(events[0].isError, failed);
    const result = requests[1].messages.find((m) => m.role === 'toolResult');
    assert.equal(result.isError, failed);
    const text = result.content[0].text;
    if (outcome === 'partial') {
      assert.match(text, /merged: fan\/good/);
      assert.match(text, /FAILED: fan\/bad.*child endpoint failed/);
      assert.match(text, /Preserved worktrees:.*fan.bad/);
      assert.match(text, /Run digest:/);
      assert.equal(await readFile(join(cwd, 'repair.txt'), 'utf8'), 'repair\n');
      assert.equal(git('branch', '--list', '--format=%(refname:short)', 'fan/bad'), 'fan/bad');
    } else if (outcome === 'empty') assert.match(text, /no changes made: fan\/good/);
    else {
      assert.match(text, /committed \(not merged\): fan\/good/);
      assert.equal(git('show', 'fan/good:repair.txt'), 'repair');
    }
  });
}

test('real SDK: long tools are not misclassified as model stalls', { timeout: 5000 }, async (t) => {
  const tool = defineTool({ name: 'slow', label: 'Slow', description: 'Test tool', parameters: Type.Object({}),
    execute: async () => { await new Promise((r) => setTimeout(r, 300)); return { content: [{ type: 'text', text: 'done' }] }; } });
  const { session } = await harness(t, ({ n, finish }) => finish(n === 1
    ? { stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'slow', name: 'slow', arguments: {} }] }
    : { content: [{ type: 'text', text: 'Done.' }] }), { tools: ['slow'], customTools: [tool] });
  await session.prompt('work');
  assert.equal(session.errorMessage, undefined);
});

test('bash commands get a default deadline while explicit build timeouts survive', async () => {
  const calls = [];
  const tool = withBashTimeout({ description: 'bash', execute: async (...args) => calls.push(args) });
  await tool.execute('one', { command: 'grep stuff' });
  await tool.execute('two', { command: 'build', timeout: 900 });
  assert.equal(calls[0][1].timeout, 120);
  assert.equal(calls[1][1].timeout, 900);
});

test('direct SDK bash execution used by shell escapes respects cancellation', { timeout: 5000 }, async () => {
  const controller = new AbortController();
  const bash = createBashToolDefinition(tmpdir());
  const pending = bash.execute('shell-escape', { command: 'sleep 10' }, controller.signal);
  const timer = setTimeout(() => controller.abort(), 50);
  try { await assert.rejects(pending, /aborted/i); }
  finally { clearTimeout(timer); }
});

test('real SDK bash: omitted timeout stops a silent shell and the agent can continue', { timeout: 5000 }, async (t) => {
  const bash = withBashTimeout(createBashToolDefinition(tmpdir()), 0.05);
  const { session } = await harness(t, ({ n, finish }) => finish(n === 1
    ? { stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'bash-1', name: 'bash', arguments: { command: 'sleep 10' } }] }
    : { content: [{ type: 'text', text: 'The search timed out; narrowing scope.' }] }), { tools: ['bash'], customTools: [bash] });
  await session.prompt('search');
  const result = session.messages.find((m) => m.role === 'toolResult');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /timed out/);
  assert.equal(session.errorMessage, undefined);
});

test('real SDK: retry after a tool preserves its result without executing it twice', { timeout: 5000 }, async (t) => {
  let calls = 0;
  const tool = defineTool({ name: 'save', label: 'Save', description: 'Test side effect', parameters: Type.Object({}),
    execute: async () => { calls++; return { content: [{ type: 'text', text: 'Saved artifact.' }] }; } });
  const { session, requests } = await harness(t, ({ n, finish }) => finish(n === 1
    ? { stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'save-1', name: 'save', arguments: {} }] }
    : n === 2 ? { stopReason: 'error', errorMessage: 'Connection error.' }
    : { content: [{ type: 'text', text: 'All done.' }] }), { tools: ['save'], customTools: [tool] });
  await session.prompt('save');
  assert.equal(session.errorMessage, undefined);
  assert.equal(calls, 1);
  assert.equal(requests.length, 3);
  assert.ok(requests[2].messages.some((m) => m.role === 'toolResult' && m.content[0].text === 'Saved artifact.'));
});

test('real SDK: total retry budget survives successful tool rounds between failures', { timeout: 5000 }, async (t) => {
  let calls = 0;
  const tool = defineTool({ name: 'probe', label: 'Probe', description: 'Test data', parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: `result ${++calls}` }] }) });
  const { session, requests } = await harness(t, ({ n, finish }) => finish(n % 2
    ? { stopReason: 'toolUse', content: [{ type: 'toolCall', id: `probe-${n}`, name: 'probe', arguments: {} }] }
    : { stopReason: 'error', errorMessage: 'Connection error.' }), { tools: ['probe'], customTools: [tool] });
  await session.prompt('inspect');
  assert.match(session.errorMessage, /three retries exhausted/);
  assert.equal(requests.length, 8);
});
