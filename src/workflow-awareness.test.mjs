// Capture actual CLI requests: the shipped harness must advertise its own
// overnight workflow in conversation, even when no repo document names it.
// UNDER_DIST=/absolute/isolated/dist node --test packages/under/src/workflow-awareness.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStubEndpoint } from './test-support/stub-endpoint.mjs';

const dist = process.env.UNDER_DIST
  ? resolve(process.env.UNDER_DIST)
  : fileURLToPath(new URL('../dist/', import.meta.url));
const cli = join(dist, 'index.js');
const prompt = "what else haven't we finished yet and what nightperson tasks could we run";

async function capture(t, { repl = false, workflowChild = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'under-workflow-awareness-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const stub = await startStubEndpoint({ contextLength: 131072, replyText: 'Here are task candidates to choose from.' });
  t.after(() => stub.close());
  const args = [cli, '--base-url', stub.baseUrl, '-m', 'custom/stub-model'];
  if (!repl) args.push('--', prompt);
  const env = {
    ...process.env, HOME: home, UNDER_NO_TELEMETRY: '1',
    UNDER_NO_ACTIVITY: '1', UNDER_NO_EGRESS_NOTICE: '1', UNDER_ALLOW_NO_TOOLS: '1',
    UNDERCLASS_LMSTUDIO_BASE: 'http://127.0.0.1:1/v1',
    UNDERCLASS_OLLAMA_BASE: 'http://127.0.0.1:1/v1',
    UNDER_WORKFLOW_DEPTH: workflowChild ? '1' : '',
  };
  const result = await new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, args, { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.once('error', reject);
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.once('close', code => { clearTimeout(timer); resolveResult({ code, out, err }); });
    child.stdin.end(repl ? `${prompt}\n` : '');
  });
  assert.equal(result.code, 0, result.err);
  assert.equal(stub.state.requests.length, 1, 'candidate discovery must remain one conversation turn');
  const messages = stub.state.requests[0].messages;
  assert.ok(messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(prompt)));
  return messages.filter(message => ['system', 'developer'].includes(message.role))
    .map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n');
}

for (const repl of [true, false]) {
  test(`${repl ? 'REPL' : 'one-shot'} tells the model how to recognize and choose overnight tasks`, async t => {
    const system = await capture(t, { repl });
    assert.match(system, /nightmode, nightperson/);
    assert.match(system, /existing overnight workflow/);
    assert.match(system, /under workflow --list/);
    assert.match(system, /under workflow overnight --args/);
    assert.match(system, /real test\/build command/);
    assert.match(system, /asking for candidates does not authorize starting a run/);
    assert.match(system, /current model options \(such as --free\)/);
  });
}

test('workflow children are not instructed to launch nested workflows', async t => {
  const system = await capture(t, { workflowChild: true });
  assert.doesNotMatch(system, /under workflow overnight --args/);
});

test('advertised discovery and overnight dry-run work without inference', async () => {
  const run = args => new Promise((resolveResult, reject) => execFile(process.execPath, [cli, 'workflow', ...args],
    { timeout: 15_000, encoding: 'utf8' }, (error, stdout, stderr) => error ? reject(new Error(stderr || error.message)) : resolveResult(stdout)));
  assert.match(await run(['--list']), /overnight/);
  const dryRun = await run(['overnight', '--args', JSON.stringify({ task: 'Concrete task', land: 'none' }),
    '--verify', 'node --version', '--free', '--dry-run']);
  assert.match(dryRun, /overnight/);
});
