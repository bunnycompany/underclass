import test from 'node:test';
import assert from 'node:assert/strict';
import { promptProgressObserver, withPromptProgress, splashReasoningEffort } from '../dist/prompt-progress.js';
import { streamHealthObserver } from '../dist/stream-health.js';

test('stream health counts fragmented SSE without retaining payloads', () => {
  const reported = [];
  const observer = streamHealthObserver(12, (health) => reported.push(health));
  const data = new TextEncoder().encode(': keepalive\n\n' +
    'data: {"choices":[{"delta":{"content":"secret Ω","reasoning_content":"private","tool_calls":[{"id":"secret-id","function":{"arguments":"{\\"key\\":\\"secret\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":1}}\r\n\r\n' +
    'data: malformed-secret\n\ndata: [DONE]\n\n');
  for (const byte of data) observer.observe(new Uint8Array([byte]));
  observer.finish('eof'); observer.finish('aborted');
  assert.equal(reported.length, 1);
  assert.equal(reported[0].bytes, data.length);
  assert.equal(reported[0].contentCharacters, 'secret Ω'.length);
  assert.equal(reported[0].reasoningCharacters, 7);
  assert.equal(reported[0].toolDeltas, 1);
  assert.equal(reported[0].finishSeen, true);
  assert.equal(reported[0].doneSeen, true);
  assert.equal(reported[0].usageSeen, true);
  assert.equal(reported[0].invalidLines, 1);
  assert.doesNotMatch(JSON.stringify(reported), /secret|private|prompt_tokens/);
});

test('stream health bounds lines, distinguishes truncation and isolates reporter exceptions', () => {
  const reported = [];
  const observer = streamHealthObserver(1, (health) => { reported.push(health); throw new Error('logging failed'); });
  observer.observe(new TextEncoder().encode('data: ' + 'x'.repeat(70_000) + '\n\ndata: {"error":{"message":"private"}}\n\ndata: unfinished'));
  assert.doesNotThrow(() => observer.finish('read-error'));
  assert.equal(reported[0].oversizedLines, 1);
  assert.equal(reported[0].errorSeen, true);
  assert.equal(reported[0].unterminatedLine, true);
  assert.equal(reported[0].doneSeen, false);
  assert.equal(reported[0].end, 'read-error');
});

test('partial stream checkpoints are bounded, immutable and do not finalize the observer', () => {
  const reports = [];
  const observer = streamHealthObserver(3, (health) => reports.push(health), { checkpoints: true });
  const frame = new TextEncoder().encode('data: {"choices":[{"delta":{"reasoning_content":"private"}}]}\n\n');
  for (let n = 0; n < 70_000; n++) observer.observe(frame);
  assert.equal(reports.length, 16, 'endless decoding cannot produce endless diagnostic output');
  assert.deepEqual(reports.map((h) => h.dataLines), Array.from({ length: 16 }, (_, n) => 2 ** n));
  assert.ok(reports.every((h) => h.end === 'checkpoint' && Object.isFrozen(h)));
  assert.equal(reports[0].reasoningCharacters, 7, 'old snapshots do not change');
  observer.observe(new TextEncoder().encode('data: [DONE]\n\ndata: truncated'));
  observer.finish('aborted');
  observer.finish('eof');
  assert.equal(reports.length, 17);
  assert.equal(reports.at(-1).dataLines, 70_001);
  assert.equal(reports.at(-1).doneSeen, true);
  assert.equal(reports.at(-1).unterminatedLine, true);
  assert.equal(reports.at(-1).end, 'aborted');
  assert.doesNotMatch(JSON.stringify(reports), /private|reasoning_content/);
});

test('checkpoint reporter exceptions cannot interrupt decoding or terminal reporting', () => {
  const reports = [];
  const observer = streamHealthObserver(4, (health) => {
    reports.push(health); throw new Error('fixture reporter failed');
  }, { checkpoints: true });
  assert.doesNotThrow(() => observer.observe(new TextEncoder().encode('data: invalid\n\ndata: [DONE]\n\n')));
  assert.doesNotThrow(() => observer.finish('eof'));
  assert.deepEqual(reports.map((h) => h.end), ['checkpoint', 'checkpoint', 'eof']);
  assert.equal(reports.at(-1).invalidLines, 1);
  assert.equal(reports.at(-1).doneSeen, true);
});

test('fragmented SSE progress is bounded, validated, and strictly increasing', () => {
  const events = [];
  const observe = promptProgressObserver((p) => events.push(p), 7);
  const line = (processed, extra = {}) => `data: ${JSON.stringify({ prompt_progress: { processed, total: 100, cache: 32, time_ms: 10, ...extra } })}\r\n\r\n`;
  const data = new TextEncoder().encode(': heartbeat\n\n' + line(32) + line(64) + line(64) + line(12) +
    line(-1) + line(200) + line(70, { time_ms: NaN }) + 'data: [DONE]\n\n');
  for (const byte of data) observe(new Uint8Array([byte]));
  assert.deepEqual(events.map((p) => p.processed), [32, 64]);
  assert.equal(events[0].requestId, 7);
  observe(new TextEncoder().encode('data: ' + 'x'.repeat(70_000) + '\n\n' + line(96)));
  assert.deepEqual(events.map((p) => p.processed), [32, 64, 96]);
});

test('explicit Splash reasoning choices preserve default omission and reject invalid values', () => {
  assert.equal(splashReasoningEffort('none'), 'none');
  assert.equal(splashReasoningEffort('default'), undefined);
  assert.equal(splashReasoningEffort(), undefined);
  assert.throws(() => splashReasoningEffort('typo'), /Invalid Splash reasoning effort/);
});

test('an unrelated provider keeps its options and payload untouched', async () => {
  let received;
  const runtime = { streamSimple(_m, _c, options) { received = options; return 'stream'; } };
  withPromptProgress(runtime, ['custom/splash'], () => assert.fail('unexpected progress'), { reasoningEffort: 'none' });
  const options = { maxTokens: 128, onPayload: (p) => ({ ...p, marker: true }) };
  assert.equal(runtime.streamSimple({ provider: 'custom', id: 'other', api: 'openai-completions' }, {}, options), 'stream');
  assert.equal(received, options);
});

test('explicit effort composes with the existing payload hook without dropping its fields', async () => {
  let received;
  const runtime = { streamSimple(_m, _c, options) { received = options; return 'stream'; } };
  const model = { provider: 'custom', id: 'splash', api: 'openai-completions', baseUrl: 'http://unused.invalid/v1' };
  withPromptProgress(runtime, ['custom/splash'], () => {}, { reasoningEffort: 'none' });
  runtime.streamSimple(model, {}, { onPayload: async (p) => ({ ...p, marker: true }) });
  assert.deepEqual(await received.onPayload({ reasoning_effort: 'high', messages: [] }, model),
    { reasoning_effort: 'none', messages: [], marker: true, return_progress: true });
});
