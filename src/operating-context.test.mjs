import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { operatingContextPrompt, contextSummary, endpointOrigin, workflowDirective } = await import(
  process.env.UNDER_DIST ? pathToFileURL(join(process.env.UNDER_DIST, 'operating-context.js')).href : '../dist/operating-context.js');
const context = { cwd: '/work/project', platform: 'darwin', tools: ['read', 'bash'], priorMessages: 0 };

test('workflow contract distinguishes planning from implementation without mandating edits', () => {
  const prompt = workflowDirective(['read', 'grep']);
  assert.match(prompt, /Enabled tools for this phase: read, grep/);
  assert.match(prompt, /required output schema/);
  assert.match(prompt, /Do not implement the plan or modify files in a read-only phase/);
  assert.match(prompt, /do not keep rereading unchanged evidence/);
  assert.match(prompt, /Report success only from actual tool results/);
  assert.doesNotMatch(prompt, /## Repository repair|always have enough information|always permitted/);
  assert.match(workflowDirective([]), /Enabled tools for this phase: none/);
});

test('fresh session declares missing history and provides scoped recovery guidance', () => {
  const prompt = operatingContextPrompt(context);
  assert.match(prompt, /started fresh: no previous conversation/);
  assert.match(prompt, /recover a bounded handoff/);
  assert.match(prompt, /bash tool executes commands on this machine/);
  assert.match(prompt, /scoped read-only tool checks/);
  assert.match(prompt, /Rebooting, unlocking, flashing, deleting data/);
  assert.match(prompt, /stated ownership and task scope/);
  assert.match(prompt, /does not grant authority for unrelated changes/);
  assert.doesNotMatch(prompt, /all hosts are authorized|always permitted|never refuse/);
});

test('resumed context does not claim all earlier agent sessions were loaded', () => {
  const prompt = operatingContextPrompt({ ...context, priorMessages: 6 });
  assert.match(prompt, /6 messages from this session's selected history branch/);
  assert.doesNotMatch(prompt, /started fresh/);
  assert.match(prompt, /Other sessions are not automatically included/);
});

test('read-only and no-tools profiles do not claim shell access', () => {
  for (const tools of [[], ['read']]) {
    const prompt = operatingContextPrompt({ ...context, tools });
    assert.match(prompt, /No shell tool is enabled/);
    assert.doesNotMatch(prompt, /bash tool executes/);
  }
});

test('diagnostic context exposes provenance without URL credentials or tokens', () => {
  const summary = contextSummary({ ...context, model: 'custom/local',
    endpoint: 'http://user:secret@example.local:8103/private-key?token=secret#secret',
    messages: 2, memorySources: ['global preferences', 'project AGENTS.md'] });
  assert.match(summary, /http:\/\/example.local:8103/);
  assert.doesNotMatch(summary, /secret|private-key|user:/);
  assert.match(summary, /0 messages loaded at launch; 2/);
  assert.match(summary, /not a tool\/protocol compatibility certification/);
  assert.equal(endpointOrigin('file:///secret'), 'unknown');
  assert.equal(endpointOrigin('not a url'), 'unknown');
});
