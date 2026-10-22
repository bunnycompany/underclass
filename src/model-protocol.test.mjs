// Compile to an isolated directory, then UNDER_DIST=/absolute/path node --test this-file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setImmediate as tick } from 'node:timers/promises';
import { createAgentSession, SessionManager, SettingsManager, defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { sdkDependency } from './test-support/sdk-dependency.mjs';

const dist = process.env.UNDER_DIST ? pathToFileURL(resolve(process.env.UNDER_DIST) + '/') : new URL('../dist/', import.meta.url);
const { withModelProtocolGuard, MODEL_PROTOCOL_ERROR, MODEL_PROTOCOL_PREFIX_LIMIT } = await import(new URL('model-protocol.js', dist));
const { Display, attachDisplay } = await import(new URL('display.js', dist));
// Test the installed SDK, resolving its own dependency, without adding a direct
// production dependency on pi-ai or making any network/server/model calls.
const { streamSimple: realStream } = await import(sdkDependency('api/openai-completions.js'));
const { lazyStream } = await import(sdkDependency('api/lazy.js'));
const { createAssistantMessageEventStream } = await import(sdkDependency('utils/event-stream.js'));
const { isRetryableAssistantError } = await import(sdkDependency('utils/retry.js'));

const model = { id: 'fixture-503-timeout', name: 'fixture', api: 'openai-completions', provider: 'custom',
  baseUrl: 'http://fixture.invalid/v1', reasoning: true, input: ['text'], contextWindow: 131072, maxTokens: 8192,
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } };
const usage = { input: 17, output: 9, cacheRead: 0, cacheWrite: 0, totalTokens: 26,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const message = (extra = {}) => ({ role: 'assistant', content: [], api: model.api, provider: model.provider,
  model: model.id, timestamp: 123, stopReason: 'stop', usage: structuredClone(usage), ...extra });
const chunk = (delta = {}, finish_reason = null, extra = {}) => ({ id: 'fixture', object: 'chat.completion.chunk',
  created: 0, model: model.id, choices: [{ index: 0, delta, finish_reason }], ...extra });
const finish = (reason = 'stop') => chunk({}, reason, { usage: { prompt_tokens: 17, completion_tokens: 9, total_tokens: 26 } });
const toolDelta = { tool_calls: [{ index: 0, id: 'read-1', type: 'function', function: { name: 'read_fixture', arguments: '{"path":"fixture"}' } }] };

function wire(t, frames, { holdOpen = false } = {}) {
  const requests = [], signals = [];
  const previous = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input instanceof Request ? input.url : input), model.baseUrl + '/chat/completions');
    requests.push(JSON.parse(init.body));
    const signal = init.signal;
    signals.push(signal);
    if (signal.aborted) throw signal.reason;
    let index = 0, closed = false, release;
    const data = typeof frames === 'function' ? frames(requests.length) : frames;
    const body = new ReadableStream({
      start(controller) {
        signal.addEventListener('abort', () => {
          release?.();
          if (!closed) { closed = true; controller.error(new DOMException('Aborted', 'AbortError')); }
        }, { once: true });
      },
      async pull(controller) {
        await tick();
        if (closed) return;
        if (index < data.length) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data[index++])}\n\n`));
        else if (holdOpen) await new Promise((yes) => { release = yes; });
        else { closed = true; controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); controller.close(); }
      },
      cancel() { closed = true; release?.(); },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  };
  t.after(() => { globalThis.fetch = previous; });
  const runtime = {
    getModel: () => model,
    hasConfiguredAuth: () => true, isUsingOAuth: () => false,
    checkAuth: async () => ({ apiKey: 'fixture' }), getAuth: async () => ({ auth: { apiKey: 'fixture' } }),
    streamSimple(m, context, options) { return lazyStream(m, async () => realStream(m, context, { ...options, apiKey: 'fixture' })); },
  };
  withModelProtocolGuard(runtime);
  return { runtime, requests, signals };
}

async function sessionFixture(t, runtime) {
  const dir = await mkdtemp(join(tmpdir(), 'under-protocol-test-'));
  let executed = 0;
  const tool = defineTool({ name: 'read_fixture', label: 'Read fixture', description: 'Read fixture',
    parameters: Type.Object({ path: Type.String() }), execute: async () => {
      executed++;
      return { content: [{ type: 'text', text: 'fixture contents' }] };
    } });
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, model, modelRuntime: runtime,
    sessionManager: SessionManager.inMemory(dir), tools: ['read_fixture'], customTools: [tool],
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } }) });
  const events = [], references = [], output = [];
  session.subscribe((event) => { events.push(structuredClone(event)); references.push(event); });
  const display = new Display({ write(text) { output.push(text); }, isTTY: false }, { ansi: false, unicode: true, ticker: false });
  const detach = attachDisplay(session, display);
  t.after(async () => { detach(); session.dispose(); await rm(dir, { recursive: true, force: true }); });
  return { session, events, references, output, executed: () => executed };
}

async function collect(stream) {
  const events = [];
  for await (const event of stream) {
    events.push(structuredClone(event));
    // The agent asks for result() while handling the terminal event.
    if (event.type === 'done' || event.type === 'error') await stream.result();
  }
  return { events, result: await stream.result(), text: events.filter((e) => e.type === 'text_delta').map((e) => e.delta).join('') };
}

test('real SDK: leaked Muse text followed by a valid tool call never displays, persists, executes, or retries', { timeout: 10000 }, async (t) => {
  for (const header of [' to=self<|message|>', ' to=user<|message|>', ' to=read_fixture<|message|>', '<|start|>assistant to=user<|message|>']) {
    await t.test(header, async (t) => {
      const leaked = `${header}PRIVATE_THOUGHT<|eom|><|start|>assistant to=user<|message|>raw answer`;
      // First variant genuinely splits every header character on the SSE wire.
      // Others put text and a valid tool in the same frame, followed by a valid finish.
      const frames = header.includes('self')
        ? [...header].map((content) => chunk({ content })).concat(chunk({ content: leaked.slice(header.length), ...toolDelta }), finish('tool_calls'))
        : [chunk({ content: leaked, ...toolDelta }), finish('tool_calls')];
      const w = wire(t, frames);
      const f = await sessionFixture(t, w.runtime);
      await f.session.prompt('Read the fixture.');
      assert.equal(w.requests.length, 1);
      assert.equal(w.signals[0].aborted, true);
      assert.equal(f.executed(), 0);
      assert.equal(f.events.filter((e) => e.type === 'auto_retry_start' || e.type === 'tool_execution_start').length, 0);
      const final = f.session.messages.at(-1);
      assert.equal(final.stopReason, 'error');
      assert.equal(final.errorMessage, MODEL_PROTOCOL_ERROR);
      assert.deepEqual(final.content, []);
      assert.equal(isRetryableAssistantError(final), false);
      for (const value of [f.events, f.references, f.session.messages, f.session.sessionManager.getEntries(), f.output]) {
        assert.doesNotMatch(JSON.stringify(value), /to=self|to=user|to=read_fixture|<\|message\|>|PRIVATE_THOUGHT/);
      }
      assert.match(f.output.join(''), /chat template/);
    });
  }
});

test('real SDK: malformed prefix aborts promptly without waiting for finish or transport closure', { timeout: 3000 }, async (t) => {
  const w = wire(t, [chunk({ content: ' to=se' }), chunk({ content: 'lf<|mess' }), chunk({ content: 'age|>private' })], { holdOpen: true });
  const out = await collect(w.runtime.streamSimple(model, { messages: [] }));
  assert.equal(out.result.errorMessage, MODEL_PROTOCOL_ERROR);
  assert.equal(out.text, '');
  assert.equal(w.signals[0].aborted, true);
});

test('real SDK: structured thinking and valid tool streams retain their behavior', { timeout: 5000 }, async (t) => {
  const thought = ' to=self<|message|>quoted inside structured thinking';
  const w = wire(t, (n) => n === 1
    ? [chunk({ reasoning_content: thought }), chunk(toolDelta), finish('tool_calls')]
    : [chunk({ content: 'The fixture is ready.' }), finish()]);
  const f = await sessionFixture(t, w.runtime);
  await f.session.prompt('Read fixture');
  assert.equal(f.executed(), 1);
  assert.equal(w.requests.length, 2);
  assert.ok(w.signals.every((signal) => !signal.aborted));
  assert.equal(f.session.messages.at(-1).content[0].text, 'The fixture is ready.');
  assert.equal(f.events.filter((e) => e.type === 'message_update' && e.assistantMessageEvent.type === 'thinking_delta')
    .map((e) => e.assistantMessageEvent.delta).join(''), thought);
  assert.equal(f.session.messages.at(-1).usage.input, 17);
  assert.equal(f.session.messages.at(-1).usage.output, 9);
});

test('real SDK: ordinary prose, code, quotes, incomplete prefixes and generic role headers pass unchanged', { timeout: 10000 }, async (t) => {
  for (const text of ['Hello Ω 🌙', 'to=', ' to=self', 'assistant', 'assistant<|message|> is a token example',
    '<|start|>assistant', '<|message|>', 'to=self is a routing example.', '"to=self<|message|>"',
    '`to=self<|message|>`', '```text\nto=self<|message|>\n```', '> to=self<|message|>',
    '    to=self<|message|>indented code', '\tto=self<|message|>indented code',
    'The wire contains to=self<|message|> and <|eom|>.']) {
    await t.test(text, async (t) => {
      const w = wire(t, [...text].map((content) => chunk({ content })).concat(finish('length')));
      let payloads = 0, responses = 0;
      const out = await collect(w.runtime.streamSimple(model, { messages: [] }, {
        onPayload(payload) { payloads++; return payload; }, onResponse() { responses++; },
      }));
      assert.equal(out.text, text);
      assert.equal(out.result.content[0].text, text);
      assert.equal(out.result.stopReason, 'length');
      assert.equal(out.events.at(-1).reason, 'length');
      assert.equal(out.result.usage.totalTokens, 26);
      assert.ok(out.result.usage.cost.total > 0);
      assert.equal(payloads, 1); assert.equal(responses, 1);
      assert.equal(w.signals[0].aborted, false);
    });
  }
});

test('real SDK: ordinary provider and missing-finish errors are preserved', { timeout: 5000 }, async (t) => {
  for (const [frames, expected] of [
    [[chunk({ content: 'to=' })], /without finish_reason/],
    [[{ error: { message: 'fixture rejected request', type: 'invalid_request_error', code: 'fixture' } }], /fixture rejected request/],
  ]) await t.test(String(expected), async (t) => {
    const w = wire(t, frames);
    const caller = new AbortController();
    const out = await collect(w.runtime.streamSimple(model, { messages: [] }, { signal: caller.signal }));
    assert.equal(out.result.stopReason, 'error');
    assert.match(out.result.errorMessage, expected);
    assert.equal(out.text, frames.length && frames[0].choices ? 'to=' : '');
    assert.equal(caller.signal.aborted, false);
  });
});

test('real SDK: caller cancellation survives a buffered prefix', { timeout: 3000 }, async (t) => {
  const w = wire(t, [chunk({ content: 'to=se' })], { holdOpen: true });
  const controller = new AbortController();
  const stream = w.runtime.streamSimple(model, { messages: [] }, { signal: controller.signal });
  const events = [];
  for await (const event of stream) {
    events.push(event);
    if (event.type === 'text_start') controller.abort();
  }
  const result = await stream.result();
  assert.equal(result.stopReason, 'aborted');
  assert.equal(result.content[0].text, 'to=se');
  assert.equal(events.filter((e) => e.type === 'text_delta').map((e) => e.delta).join(''), 'to=se');
  assert.notEqual(result.errorMessage, MODEL_PROTOCOL_ERROR);
});

test('mutable SDK partials and result-only callers cannot bypass detection', async () => {
  for (const resultOnly of [false, true]) {
    let signal;
    const runtime = { streamSimple(_m, _c, options) {
      signal = options.signal;
      const source = createAssistantMessageEventStream();
      const partial = message();
      source.push({ type: 'start', partial });
      partial.content.push({ type: 'text', text: ' to=self<|message|>PRIVATE_THOUGHT' },
        { type: 'toolCall', id: 'x', name: 'read_fixture', arguments: { path: 'fixture' } });
      source.push({ type: 'text_delta', contentIndex: 0, delta: partial.content[0].text, partial });
      partial.stopReason = 'toolUse';
      source.push({ type: 'done', reason: 'toolUse', message: partial });
      return source;
    } };
    withModelProtocolGuard(runtime);
    const stream = runtime.streamSimple(model, { messages: [] });
    const out = resultOnly ? { result: await stream.result(), events: [] } : await collect(stream);
    assert.equal(out.result.errorMessage, MODEL_PROTOCOL_ERROR);
    assert.doesNotMatch(JSON.stringify(out), /PRIVATE_THOUGHT|<\|message\|>|read_fixture/);
    assert.equal(signal.aborted, true);
  }
});

test('prefix buffering is bounded and consumer exit aborts upstream', async () => {
  let pulled = 0, signal, returned = false;
  const runtime = { streamSimple(_m, _c, options) {
    signal = options.signal;
    const partial = message({ content: [{ type: 'text', text: '' }] });
    return {
      async *[Symbol.asyncIterator]() {
        try {
          yield { type: 'start', partial };
          for (let i = 0; i < 100000; i++) {
            pulled++;
            const delta = i < 3 ? 'to='[i] : 'a';
            partial.content[0].text += delta;
            yield { type: 'text_delta', contentIndex: 0, delta, partial };
          }
        } finally { returned = true; }
      },
      async result() { return partial; },
    };
  } };
  withModelProtocolGuard(runtime);
  const stream = runtime.streamSimple(model, { messages: [] });
  const result = stream.result(); // concurrent result() must not steal events
  for await (const event of stream) {
    if (event.type === 'text_delta') {
      assert.equal(pulled, MODEL_PROTOCOL_PREFIX_LIMIT);
      assert.ok(event.delta.length <= MODEL_PROTOCOL_PREFIX_LIMIT);
      break;
    }
  }
  await assert.rejects(result, /consumption cancelled/);
  assert.equal(signal.aborted, true);
  assert.equal(returned, true);
});

test('large ambiguous chunks pass without truncation; result-only success and thrown errors survive', async () => {
  const text = 'to=' + 'a'.repeat(1024 * 1024);
  const final = message({ content: [{ type: 'text', text }] });
  const runtime = { streamSimple() {
    const source = createAssistantMessageEventStream();
    source.push({ type: 'start', partial: final });
    source.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: final });
    source.push({ type: 'done', reason: 'stop', message: final });
    return source;
  } };
  withModelProtocolGuard(runtime);
  assert.equal((await collect(runtime.streamSimple(model, { messages: [] }))).text, text);
  assert.deepEqual(await runtime.streamSimple(model, { messages: [] }).result(), final);
  const failure = new Error('fixture iterator failure');
  const broken = { streamSimple() { return { async *[Symbol.asyncIterator]() { throw failure; }, async result() { throw failure; } }; } };
  withModelProtocolGuard(broken);
  const stream = broken.streamSimple(model, { messages: [] });
  await assert.rejects(collect(stream), (error) => error === failure);
  await assert.rejects(stream.result(), (error) => error === failure);
});

test('an exhausted stream with a pending result becomes an unfinished-stream error', { timeout: 3000 }, async () => {
  for (const resultOnly of [false, true]) {
    const partial = message({ stopReason: 'pending', content: [{ type: 'text', text: 'to=' }] });
    let signal;
    const runtime = { streamSimple(_m, _c, options) {
      signal = options.signal;
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'text_delta', contentIndex: 0, delta: 'to=', partial };
        },
        async result() { return partial; },
      };
    } };
    withModelProtocolGuard(runtime);
    const stream = runtime.streamSimple(model, { messages: [] });
    const out = resultOnly ? { result: await stream.result() } : await collect(stream);
    assert.deepEqual(out.result, { ...partial, stopReason: 'error',
      errorMessage: 'Model stream ended without a terminal stop reason.' });
    assert.equal(partial.stopReason, 'pending');
    assert.equal(signal.aborted, true);
    assert.equal(isRetryableAssistantError(out.result), true);
    assert.strictEqual(await stream.result(), out.result);
    if (!resultOnly) {
      assert.equal(out.text, 'to=');
      assert.deepEqual(out.events.map((event) => event.type), ['text_delta', 'error']);
      assert.deepEqual(out.events.at(-1), { type: 'error', reason: 'error', error: out.result });
    }
  }
});

test('result-only upstream completion preserves every terminal stop reason', { timeout: 3000 }, async () => {
  for (const stopReason of ['stop', 'length', 'toolUse', 'deferred', 'error', 'aborted']) {
    const final = message({ stopReason });
    const runtime = { streamSimple() {
      return { async *[Symbol.asyncIterator]() {}, async result() { return final; } };
    } };
    withModelProtocolGuard(runtime);
    const out = await collect(runtime.streamSimple(model, { messages: [] }));
    assert.strictEqual(out.result, final);
    assert.equal(out.events.length, 1);
    assert.equal(out.events[0].type, ['error', 'aborted'].includes(stopReason) ? 'error' : 'done');
    assert.equal(out.events[0].reason, stopReason);
  }
});
