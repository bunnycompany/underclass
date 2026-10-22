import test from 'node:test';
import assert from 'node:assert/strict';
import { deniesToolAccess, resumedToolContext, TOOL_ACCESS_CORRECTION } from '../dist/tool-access.js';
const input = { request: 'can you try it for me', tools: ['bash', 'read'], toolCalls: 0 };

test('a false blanket capability claim is checked against real tools, not a verb whitelist', () => {
  for (const text of ["No — I can’t access your computer or your plugged-in device.",
    "I don't have access to your computer.", "I cannot run commands on your machine."]) {
    assert.equal(deniesToolAccess({ ...input, text }), true, text);
    assert.equal(deniesToolAccess({ ...input, text, tools: ['read'] }), false);
    assert.equal(deniesToolAccess({ ...input, text, toolCalls: 1 }), false);
    assert.equal(deniesToolAccess({ ...input, text, request: 'Explain why this happens; do not run commands.' }), false);
    for (const request of ['can you actually do it now', 'yes please', 'no i already have it plugged in',
      'Why are you saying that?', 'Do it for me', 'you have the tools']) {
      assert.equal(deniesToolAccess({ ...input, text, request }), true, request);
    }
  }
});

test('resumed capability refresh preserves history and stops at actual tool evidence', () => {
  const old = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: "I cannot run commands on your machine." }] };
  const messages = [{ role: 'user', content: 'Inspect the fixture.' }, old];
  const before = JSON.stringify(messages);
  const note = resumedToolContext(messages, ['bash', 'read']);
  assert.match(note, /unverified capability claims, not tool results/);
  assert.match(note, /Current enabled tools: bash, read/);
  assert.equal(JSON.stringify(messages), before);
  assert.equal(resumedToolContext(messages, ['read']), undefined);
  assert.equal(resumedToolContext([...messages, { role: 'toolResult', content: [] }], ['bash']), undefined);
  assert.equal(resumedToolContext([...messages, ...Array.from({ length: 20 }, () => ({ role: 'user', content: 'other context' }))], ['bash']), undefined);
  assert.equal(resumedToolContext([{ ...old, content: [{ type: 'text', text: 'The device is offline.' }] }], ['bash']), undefined);
});

test('never retry explanations, quotations, authorization refusals or concrete blockers', () => {
  for (const text of ['Here is how to inspect a phone.', 'ADB is not installed.',
    "I can't access your computer without permission.", 'The device is offline.',
    'The old model said: “I cannot access your computer.”',
    '> I cannot access your computer', '```text\nI cannot access your computer\n```',
    'No devices found; please connect one.', "I can't unlock this device for you."]) {
    assert.equal(deniesToolAccess({ ...input, text }), false, text);
  }
  assert.match(TOOL_ACCESS_CORRECTION, /does not establish ownership, grant permission/);
  assert.match(TOOL_ACCESS_CORRECTION, /Do not reboot, unlock, flash, delete, install/);
});
