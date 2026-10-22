import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { startStubEndpoint } from './test-support/stub-endpoint.mjs';
import { SessionManager } from '@earendil-works/pi-coding-agent';

const entry = process.env.UNDER_DIST ? join(process.env.UNDER_DIST, 'index.js') : fileURLToPath(new URL('../dist/index.js', import.meta.url));
const denial = "No — I can't access your computer. You'll need to run commands yourself.";

async function fixture(t, replyForRequest, { tools = true, workflow = false, scripted = false, interruptOnCall, resume = false,
  request = 'Can you try it for me? Check the local fixture with a read-only command.' } = {}) {
  // macOS exposes /var as /private/var to child process.cwd(). Seed the same
  // canonical cwd, or --continue correctly refuses the other spelling.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'under-tool-access-wire-')));
  const state = join(root, 'state'), cwd = join(root, 'project');
  await mkdir(join(state, '.underclass', 'pi'), { recursive: true });
  await mkdir(cwd);
  if (resume) {
    const sm = SessionManager.create(cwd, join(state, '.underclass', 'sessions'));
    for (const request of ['Inspect the local fixture using a read-only check.', 'It is already here.', 'Can you do it for me?']) {
      sm.appendMessage({ role: 'user', content: request, timestamp: Date.now() });
      sm.appendMessage({ role: 'assistant', content: [{ type: 'text', text: denial }], api: 'openai-completions',
        provider: 'custom', model: 'stub-model', stopReason: 'stop', timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    }
  }
  const stub = await startStubEndpoint({ contextLength: 131072, replyForRequest(body, call) {
    if (call === interruptOnCall) setTimeout(() => child.kill('SIGINT'), 50);
    return replyForRequest(body, call);
  } });
  t.after(async () => { await stub.close(); await rm(root, { recursive: true, force: true }); });
  await writeFile(join(state, '.underclass', 'model-map.json'), JSON.stringify({ endpoints: { local: stub.baseUrl }, tiers: { normal: { endpoint: 'local', model: 'stub-model' } } }));
  await writeFile(join(state, '.underclass', 'pi', 'settings.json'), JSON.stringify({ retry: {
    enabled: true, maxRetries: 1, baseDelayMs: 10, provider: { maxRetries: 0, timeoutMs: 10000 },
  } }));
  const preload = join(root, 'isolate.mjs');
  await writeFile(preload, `import os from 'node:os';import {syncBuiltinESMExports} from 'node:module';os.homedir=()=>${JSON.stringify(state)};syncBuiltinESMExports();`);
  const child = spawn(process.execPath, ['--import', preload, entry, '--api-key', 'none',
    ...(resume ? ['--continue'] : []),
    ...(tools ? ['--tools', 'bash'] : ['--no-tools']), ...(scripted ? [] : ['--', request])], {
    cwd, env: { ...process.env, UNDER_NO_UPDATE_CHECK: '1', UNDER_NO_TELEMETRY: '1', UNDER_NO_EGRESS_NOTICE: '1', UNDER_ALLOW_NO_TOOLS: '1',
      DANGER_API_KEY: '', UNDERCLASS_API_KEY: '', OPENAI_API_KEY: '', OPENROUTER_API_KEY: '', UNDER_FREE: '0', PI_OFFLINE: '1',
      UNDERCLASS_LMSTUDIO_BASE: 'http://127.0.0.1:1/v1', UNDERCLASS_OLLAMA_BASE: 'http://127.0.0.1:1/v1',
      UNDER_WORKFLOW_DEPTH: workflow ? '1' : '',
    }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '', err = '', sent = false, diagnosed = false;
  child.stdout.on('data', b => { out += b; });
  child.stderr.on('data', b => {
    err += b;
    if (scripted && !sent && err.includes('under →')) { sent = true; child.stdin.write(request + '\n'); }
    if (scripted && !diagnosed && /input includes|\d+ in \/ \d+ out tokens/.test(err)) {
      diagnosed = true; child.stdin.end('/errors\n/quit\n');
    }
  });
  if (!scripted) child.stdin.end();
  const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  t.after(() => { clearTimeout(timer); if (child.exitCode === null) child.kill('SIGKILL'); });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  clearTimeout(timer);
  assert.notEqual(code, null, `process timed out: ${err}`);
  const sessionDir = join(state, '.underclass', 'sessions');
  const sessions = await readdir(sessionDir);
  const entries = (await Promise.all(sessions.filter(name => name.endsWith('.jsonl')).map(name => readFile(join(sessionDir, name), 'utf8'))))
    .flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));
  return { code, out, err, requests: stub.state.requests, entries };
}

test('real SDK recovers a false tool-access denial once and executes a harmless probe', { timeout: 30_000 }, async t => {
  const result = await fixture(t, (body, call) => call === 1 ? { content: denial } : call === 2 ? {
    toolCalls: [{ id: 'probe', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'printf under-tool-access-probe' }) } }],
  } : { content: 'The read-only probe returned under-tool-access-probe.' });
  assert.equal(result.code, 0, result.err);
  assert.equal(result.requests.length, 3);
  assert.match(result.err, /correcting the model's tool-access claim once/);
  assert.match(result.err, /Ran bash/);
  assert.ok(result.requests[0].tools.some(tool => tool.function.name === 'bash'));
  const system = JSON.stringify(result.requests[0].messages.filter(m => m.role === 'system' || m.role === 'developer'));
  assert.match(system, /bash tool executes commands on this machine/);
  assert.match(system, /not read-only diagnostics/);
  assert.match(JSON.stringify(result.requests[1].messages), /Under harness capability correction/);
  assert.match(JSON.stringify(result.requests[2].messages.filter(m => m.role === 'tool')), /under-tool-access-probe/);
  assert.equal(result.entries.filter(e => e.type === 'message' && e.message?.role === 'user').length, 1, 'harness correction must not forge a user message');
  assert.equal(result.entries.filter(e => e.type === 'custom_message' && e.customType === 'under-tool-access-correction').length, 1);
});

test('resumed REPL handles an ambiguous follow-up without replaying stale capability claims as facts', { timeout: 30_000 }, async t => {
  const result = await fixture(t, (_body, call) => call === 1 ? { content: denial } : call === 2 ? {
    toolCalls: [{ id: 'probe', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'printf under-resumed-probe' }) } }],
  } : { content: 'The probe returned under-resumed-probe.' }, { resume: true, scripted: true, request: 'can you actually do it now' });
  assert.equal(result.code, 0, result.err);
  assert.equal(result.requests.length, 3);
  assert.match(result.err, /refreshed current tool capabilities/);
  assert.match(JSON.stringify(result.requests[0].messages), /Earlier assistant statements/);
  assert.ok(result.requests[0].messages.some(m => m.role === 'assistant' && JSON.stringify(m.content).includes("can't access")), 'history must not be deleted or rewritten');
  assert.doesNotMatch(JSON.stringify(result.requests[0].messages), /## Repository repair|## Non-interactive run/);
  assert.equal(result.entries.filter(e => e.type === 'message' && e.message?.role === 'user').length, 4);
  assert.equal(result.entries.filter(e => e.type === 'custom_message' && e.customType === 'under-resumed-tool-context').length, 1);
  assert.equal(result.entries.filter(e => e.type === 'custom_message' && e.customType === 'under-tool-access-correction').length, 1);
  assert.match(JSON.stringify(result.requests[2].messages.filter(m => m.role === 'tool')), /under-resumed-probe/);
});

test('cancelling a corrective turn uses the same abort guards and never starts another attempt', { timeout: 30_000 }, async t => {
  const result = await fixture(t, (_body, call) => call === 1 ? { content: denial } : { stall: true }, { interruptOnCall: 2 });
  assert.notEqual(result.code, 0);
  assert.equal(result.requests.length, 2);
  assert.doesNotMatch(result.err, /fallback|no checks were run/);
});

test('a stubborn capability denial stops after one correction and exits nonzero', { timeout: 30_000 }, async t => {
  const result = await fixture(t, () => ({ content: denial }));
  assert.equal(result.code, 1, result.err);
  assert.equal(result.requests.length, 2, 'must not loop or hop models to overcome a refusal');
  assert.match(result.err, /no checks were run/);
});

test('plain answers, no-tools runs and workflow contracts get no corrective inference', { timeout: 60_000 }, async t => {
  for (const [content, opts] of [['A conceptual answer; no checks needed.', {}], [denial, { tools: false }], [denial, { workflow: true }],
    ["I can't access your computer without authorization.", {}]]) {
    const result = await fixture(t, () => ({ content }), opts);
    assert.equal(result.code, 0, result.err);
    assert.equal(result.requests.length, 1);
    assert.doesNotMatch(result.err, /correcting the model/);
  }
});

test('real SDK provider retry recovers with compact diagnostics; /errors does not invoke inference', { timeout: 30_000 }, async t => {
  const result = await fixture(t, (_body, call) => call === 1
    ? { httpStatus: 502, errorBody: { error: { message: 'Provider returned error', code: 502, metadata: { raw: 'diagnostic-only-provider-body' } } } }
    : { content: 'Recovered reply.' }, { scripted: true, tools: false, request: 'hello' });
  assert.equal(result.code, 0, result.err);
  assert.equal(result.requests.length, 2);
  assert.match(result.out, /Recovered reply/);
  assert.doesNotMatch(result.out, /Provider returned error|diagnostic-only-provider-body/);
  assert.match(result.err, /provider unavailable \(502\)/);
  assert.match(result.err, /responding with stub-model/);
  assert.match(result.err, /diagnostic-only-provider-body/);
  const beforeDetails = result.err.split('1. stub-model')[0];
  assert.doesNotMatch(beforeDetails, /diagnostic-only-provider-body/);
});
