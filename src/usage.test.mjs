import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionUsage, totalInputTokens } from '../dist/usage.js';

test('Pi input categories include both cache reads and writes exactly once', () => {
  assert.equal(totalInputTokens({ input: 100, cacheRead: 3000, cacheWrite: 900, output: 50 }), 4000);
  assert.deepEqual(sessionUsage({ messages: [{ usage: { input: 0, cacheRead: 1000, output: 0 } }] }),
    { input: 1000, output: 0, cacheRead: 1000, cacheWrite: 0, sawUsage: true });
  assert.equal(sessionUsage({ messages: [{ usage: {} }] }).sawUsage, false);
});

test('per-turn and abandoned-branch accounting use the same categories without double counting', () => {
  const session = { messages: [{ usage: { input: 100, output: 10 } }, { usage: { input: 20, cacheRead: 80, output: 5 } }],
    getSessionStats: () => ({ tokens: { input: 150, cacheRead: 280, cacheWrite: 30, output: 40 } }) };
  assert.deepEqual(sessionUsage(session, 1), { input: 100, output: 5, cacheRead: 80, cacheWrite: 0, sawUsage: true });
  assert.deepEqual(sessionUsage(session, 0, true), { input: 460, output: 40, cacheRead: 280, cacheWrite: 30, sawUsage: true });
});

test('captured Splash repair usage reports 23,906 input tokens, including 21,792 cached tokens', () => {
  // Usage fields from the four assistant messages in the Sept 29 live repair.
  const usages = [
    { input: 1721, cacheRead: 4096, output: 39 },
    { input: 121, cacheRead: 5792, output: 104 },
    { input: 155, cacheRead: 5888, output: 72 },
    { input: 117, cacheRead: 6016, output: 66 },
  ];
  const usage = sessionUsage({ messages: usages.map((usage) => ({ usage })) });
  assert.equal(usage.input, 23906);
  assert.equal(usage.cacheRead, 21792);
  assert.equal(usage.output, 281);
});
