import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ActivityStore, activities, attachActivity, artifactLink, startActivityBatch } from '../dist/activity.js';
import { ActivityTerminal, activityLines, activityPhaseLabel } from '../dist/activity-terminal.js';
import { SpawnUnderRunner } from '../dist/runner.js';
import { fileURLToPath } from 'node:url';

function session() {
  const events = new EventEmitter();
  return { subscribe: (cb) => { events.on('event', cb); return () => events.off('event', cb); },
    emit: (event) => events.emit('event', event) };
}

test('batch bars count settled work, retain failure status, and never invent work for empty batches', () => {
  const store = new ActivityStore();
  const batch = startActivityBatch('portfolio audit', 3, store);
  assert.match(activityLines(store, 120).join('\n'), /0\/3/);
  batch.settle(true); batch.settle(false);
  assert.match(activityLines(store, 120).join('\n'), /2\/3/);
  assert.match(store.entries.get(batch.id).task, /1 failed/);
  batch.finish(); batch.settle(true);
  assert.equal(store.entries.get(batch.id).status, 'failed');
  assert.equal(store.entries.get(batch.id).step, 2);
  const empty = startActivityBatch('empty', 0, store);
  empty.finish();
  assert.equal(store.entries.has(empty.id), false);
});

test('prefill progress is visible without being billed as generated tokens or completed tools', () => {
  const s = session(), store = new ActivityStore();
  const stop = attachActivity(s, store);
  s.emit({ type: 'agent_start' });
  s.emit({ type: 'prompt_progress', processed: 256, total: 1024 });
  const row = store.entries.get('main');
  assert.equal(row.phase, 'prefilling');
  assert.match(row.task, /256\/1024/);
  assert.match(activityPhaseLabel(row), /Processing prompt/);
  assert.equal(row.tokens, 0);
  assert.equal(row.step, 0);
  stop();
});

test('fully cached input is measured in the activity total', () => {
  const s = session(), store = new ActivityStore();
  const stop = attachActivity(s, store);
  s.emit({ type: 'agent_start' });
  s.emit({ type: 'message_end', message: { role: 'assistant', usage: { input: 0, cacheRead: 4000, output: 2 } } });
  assert.equal(store.entries.get('main').tokens, 4002);
  assert.equal(store.entries.get('main').estimated, false);
  stop();
});

test('live estimated tokens become measured usage without counting a response twice', () => {
  const s = session(), store = new ActivityStore();
  const stop = attachActivity(s, store);
  s.emit({ type: 'agent_start' });
  s.emit({ type: 'message_start', message: { role: 'assistant' } });
  s.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '12345678' } });
  assert.equal(store.entries.get('main').tokens, 2);
  assert.equal(store.entries.get('main').estimated, true);
  s.emit({ type: 'message_end', message: { role: 'assistant', usage: { output: 5 } } });
  assert.equal(store.entries.get('main').tokens, 5);
  assert.equal(store.entries.get('main').estimated, false);
  s.emit({ type: 'message_start', message: { role: 'assistant' } });
  s.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '1234' } });
  assert.equal(store.entries.get('main').tokens, 6);
  s.emit({ type: 'message_end', message: { role: 'assistant', usage: { output: 3 } } });
  s.emit({ type: 'agent_end' });
  assert.equal(store.entries.get('main').status, 'running', 'agent_end may still be followed by a retry');
  s.emit({ type: 'agent_settled' });
  assert.equal(store.entries.get('main').tokens, 8);
  assert.equal(store.entries.get('main').status, 'done');
  stop();
});

test('missing provider usage remains an estimate, including later turns', () => {
  const s = session(), store = new ActivityStore();
  attachActivity(s, store);
  s.emit({ type: 'agent_start' });
  s.emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '12345678' } });
  s.emit({ type: 'message_end', message: { role: 'assistant' } });
  assert.equal(store.entries.get('main').tail, ''); // reasoning is not exposed in the panel
  s.emit({ type: 'agent_end' });
  s.emit({ type: 'agent_start' });
  s.emit({ type: 'message_end', message: { role: 'assistant', usage: { output: 3 } } });
  assert.equal(store.entries.get('main').tokens, 5);
  assert.equal(store.entries.get('main').estimated, true);
});

test('retry status stays live until the SDK settles and recovery clears the failed state', () => {
  const s = session(), store = new ActivityStore();
  const stop = attachActivity(s, store);
  s.emit({ type: 'agent_start' });
  s.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'error' } });
  s.emit({ type: 'agent_end' });
  s.emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000 });
  assert.equal(store.entries.get('main').status, 'running');
  assert.match(store.entries.get('main').task, /retrying 1\/3 in 2s/);
  s.emit({ type: 'agent_start' });
  s.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
  s.emit({ type: 'agent_settled' });
  assert.equal(store.entries.get('main').status, 'done');
  stop();
});

test('shell count follows tool ids; only successful publishing results add artifacts', () => {
  const s = session(), store = new ActivityStore();
  attachActivity(s, store);
  s.emit({ type: 'agent_start' });
  const begin = (id, command) => s.emit({ type: 'tool_execution_start', toolCallId: id, toolName: 'bash', args: { command } });
  const end = (id, error = false) => s.emit({ type: 'tool_execution_end', toolCallId: id, toolName: 'bash', isError: error,
    result: { content: [{ type: 'text', text: 'Published https://daybreak.spell.host/' }] } });
  begin('a', 'npm test'); begin('b', 'spell deploy');
  assert.equal(store.entries.get('main').shells, 2);
  end('a');
  assert.equal(store.artifacts().length, 0);
  end('b', true);
  assert.equal(store.artifacts().length, 0);
  begin('c', 'spell deploy'); end('c');
  assert.equal(store.entries.get('main').shells, 0);
  assert.deepEqual(store.artifacts(), [{ name: 'daybreak', url: 'https://daybreak.spell.host/' }]);
});

test('artifact URLs reject lookalikes and strip credentials in query strings', () => {
  assert.equal(artifactLink('https://spell.host.evil.example/'), null);
  assert.equal(artifactLink('https://user:secret@spell.host/a'), null);
  assert.equal(artifactLink('http://a.spell.host/'), null);
  assert.deepEqual(artifactLink('https://a.spell.host/?token=secret'), { name: 'a', url: 'https://a.spell.host/' });
});

test('known totals draw a block bar; unknown totals only count tools', () => {
  const store = new ActivityStore();
  store.start('child', 'anjan-handoff-triage', 'reading the diff');
  store.update('child', { step: 5, stepTotal: 14, tokens: 337600 });
  const lined = activityLines(store, 120).join('\n');
  assert.ok(lined.includes('▰'));
  assert.ok(lined.includes('5/14'));
  assert.ok(lined.includes('337.6k tokens'));
  const open = new ActivityStore();
  open.start('child', 'explore', 'grep');
  open.update('child', { step: 3, tokens: 12 });
  const loose = activityLines(open, 120).join('\n');
  assert.ok(loose.includes('3 tools'));
  assert.ok(!loose.includes('▰'));
});

test('footer sanitizes escape codes, clips long tasks and stays bounded', () => {
  const store = new ActivityStore();
  store.start('main', 'main', 'working');
  store.start('child', 'general-purpose', '\x1b[2JWriting run9-poll.sh ' + '界'.repeat(100));
  store.update('child', { tokens: 155700, estimated: true, artifacts: [{ name: 'daybreak-wiki', url: 'https://daybreak-wiki.spell.host/' }] });
  const lines = activityLines(store, 100);
  assert.ok(lines.join('\n').includes('~155.7k tokens'));
  assert.ok(lines.join('\n').includes('⧉ daybreak-wiki'));
  assert.ok(!lines.join('\n').includes('\x1b'));
  assert.ok(activityLines(store, 24, 3).every((l) => [...l].length <= 24));
  assert.equal(activityLines(store, 10, 0).length, 0);
});

test('footer reserves a stable region above its rows; pipes get no ANSI', () => {
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  const stream = new EventEmitter();
  Object.assign(stream, { isTTY: true, columns: 100, rows: 24 });
  let out = '';
  stream.write = (s) => { out += s; return true; };
  const store = new ActivityStore(); store.start('main', 'main', 'working');
  // Test stream eligibility independently of the test runner's piped stderr.
  const terminal = new ActivityTerminal(store, stream);
  terminal.start(true);
  terminal.prompt();
  assert.match(out, /danger mode/);
  assert.match(out, /\x1b7[\s\S]*\x1b8/);
  assert.match(out, /\x1b\[1;17r/);
  out = '';
  store.start('new-child', 'child', 'working'); terminal.refresh();
  assert.doesNotMatch(out, /\x1b\[\d+;\d+r/, 'agent updates must not move the input boundary');
  terminal.stop();
  assert.match(out, /\x1b\[r/);
  out = ''; stream.isTTY = false;
  const piped = new ActivityTerminal(store, stream); piped.start(); piped.stop();
  assert.equal(out, '');
  if (term === undefined) delete process.env.TERM; else process.env.TERM = term;
});

test('footer redraws after backspace without moving the editing cursor', async () => {
  const term = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  const stream = new EventEmitter();
  Object.assign(stream, { isTTY: true, columns: 100, rows: 24 });
  let out = '';
  stream.write = (s) => { out += s; return true; };
  const store = new ActivityStore(); store.start('main', 'main', 'working');
  const terminal = new ActivityTerminal(store, stream);
  terminal.start(true);
  out = '';
  terminal.setEditing(true);
  store.update('main', { tokens: 12 });
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.ok(out.includes('danger mode'));
  assert.match(out, /\x1b7[\s\S]*\x1b8$/);
  assert.doesNotMatch(out, /\x1b\[\d+;\d+r/);
  terminal.stop();
  if (term === undefined) delete process.env.TERM; else process.env.TERM = term;
});

test('phases distinguish waiting, real reasoning, writing, shell work and silence', () => {
  const s = session(), store = new ActivityStore();
  const stop = attachActivity(s, store);
  s.emit({ type: 'agent_start' });
  s.emit({ type: 'message_start', message: { role: 'assistant' } });
  const row = store.entries.get('main');
  assert.match(activityPhaseLabel(row), /Waiting for model/);
  s.emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'reasoning' } });
  assert.match(activityPhaseLabel(row), /Thinking/);
  assert.equal(row.tail, '', 'reasoning text remains private');
  s.emit({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', delta: '{"command":' } });
  assert.match(activityPhaseLabel(row), /Preparing tool/);
  s.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'answer' } });
  assert.match(activityPhaseLabel(row), /Writing response/);
  s.emit({ type: 'tool_execution_start', toolCallId: 'one', toolName: 'bash', args: { command: 'grep stuff' } });
  assert.match(activityPhaseLabel(row, row.lastProgress + 16000), /Running · 16s without output/);
  assert.match(activityLines(store, 80, 8, false, [], row.lastProgress + 16000).join('\n'), /Running/);
  s.emit({ type: 'tool_execution_update', toolCallId: 'one' });
  assert.match(activityPhaseLabel(row), /Running · 0s/);
  s.emit({ type: 'tool_execution_end', toolCallId: 'one', toolName: 'bash', result: {} });
  assert.match(activityPhaseLabel(row), /Waiting for model/);
  s.emit({ type: 'compaction_start' });
  assert.match(activityPhaseLabel(row), /Compacting/);
  s.emit({ type: 'agent_settled' });
  assert.equal(activityPhaseLabel(row), 'response complete');
  stop();
});

test('a reply-only turn is not shown as task success, including after a tool-using turn', () => {
  const s = session(), store = new ActivityStore();
  const stop = attachActivity(s, store);
  s.emit({ type: 'agent_start' });
  s.emit({ type: 'tool_execution_start', toolCallId: 'a', toolName: 'bash', args: {} });
  s.emit({ type: 'tool_execution_end', toolCallId: 'a', result: {} });
  s.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
  s.emit({ type: 'agent_settled' });
  assert.match(activityLines(store, 140).join('\n'), /response complete/);
  s.emit({ type: 'agent_start' });
  s.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
  s.emit({ type: 'agent_settled' });
  const display = activityLines(store, 140).join('\n');
  assert.match(display, /• main  reply only · no tools run/);
  assert.doesNotMatch(display, /✓|finished/);
  s.emit({ type: 'agent_start' });
  s.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'error' } });
  s.emit({ type: 'agent_settled' });
  assert.match(activityLines(store, 140).join('\n'), /× main  failed/);
  stop();
});

test('real child progress updates before exit and never contaminates its answer', async () => {
  const snapshots = [];
  const changed = () => snapshots.push([...activities.entries.values()].map((r) => ({ ...r })));
  activities.on('change', changed);
  try {
    const runner = new SpawnUnderRunner({ entry: fileURLToPath(new URL('./test-support/activity-child.mjs', import.meta.url)) });
    const result = await runner.run({ prompt: 'test', branch: 'live-test', cwd: process.cwd() });
    assert.equal(result.text, 'answer stays clean');
    assert.ok(snapshots.some((rows) => rows.some((r) => r.label === 'live-test' && r.tokens === 17 && r.status === 'running')));
    const row = [...activities.entries.values()].find((r) => r.label === 'live-test');
    assert.equal(row.tokens, 43); assert.equal(row.estimated, false); assert.equal(row.status, 'done');
    assert.equal(row.artifacts[0].name, 'poller');
  } finally { activities.off('change', changed); }
});

test('cancelling a child terminates it and leaves a cancelled row', async () => {
  const runner = new SpawnUnderRunner({ entry: fileURLToPath(new URL('./test-support/activity-child.mjs', import.meta.url)), passthroughArgs: ['--hang'] });
  const result = runner.run({ prompt: 'test', branch: 'cancel-test', cwd: process.cwd() });
  const row = [...activities.entries.values()].find((r) => r.label === 'cancel-test');
  assert.equal(activities.cancel(row.id), true);
  await assert.rejects(result, /cancelled/);
  assert.equal(row.status, 'cancelled');
  assert.equal(activities.cancel(row.id), false);
});
