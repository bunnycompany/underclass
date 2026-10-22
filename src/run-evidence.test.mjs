import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const dist = process.env.UNDER_DIST ?? fileURLToPath(new URL('../dist/', import.meta.url));
const { collectRunEvidence, endpointFingerprint } = await import(pathToFileURL(join(dist, 'run-evidence.js')));
const { analyze, analyzeRouting } = await import(pathToFileURL(join(dist, 'learn.js')));
const base = { ts: '2026-10-19T00:00:00Z', provider: 'fixture', model: 'fixture', tools: [], toolCalls: 0,
  tokensIn: 0, tokensOut: 0, promptHead: 'Explain a concept', promptLength: 17, durationMs: 1, outcome: 'ok' };
const runs = (changes, n = 3) => Array.from({ length: n }, () => ({ ...base, ...changes }));
const collect = (changes = {}) => collectRunEvidence({ enabledTools: ['read', 'bash', 'read'],
  messages: [{ role: 'assistant', provider: 'fixture', model: 'fixture', stopReason: 'stop', usage: { input: 4000 } }],
  sinceIndex: 0, recoveryBranched: false, interrupted: false, truncated: false, outcome: 'ok', ...changes });

test('endpoint grouping excludes credentials, query and fragment, retains path and port differences', () => {
  const plain = endpointFingerprint('https://example.test:8102/v1');
  assert.equal(plain, endpointFingerprint('https://someone:secret@example.test:8102/v1/?api_key=private#hidden'));
  assert.match(plain, /^sha256:[a-f0-9]{64}$/);
  assert.notEqual(plain, endpointFingerprint('https://example.test:8101/v1'));
  assert.notEqual(plain, endpointFingerprint('https://example.test:8102/proxy/v1'));
  for (const url of [undefined, '', 'not a URL', 'file:///private/key']) assert.equal(endpointFingerprint(url), undefined);
});

test('finished response records enabled tools, not verified task completion', () => {
  const e = collect();
  assert.equal(e.completion, 'response-finished');
  assert.deepEqual(e.enabledToolsAtEnd, ['bash', 'read']);
  assert.deepEqual(e.observedAssistantModels, ['fixture/fixture']);
  assert.equal(e.maxObservedRequestInputTokens, 4000);
  assert.equal(e.taskSuccess, undefined);
});

for (const [name, changes, expected] of [
  ['interrupted even when legacy outcome is ok', { interrupted: true }, 'interrupted'],
  ['bounded abort', { outcome: 'aborted' }, 'interrupted'],
  ['truncated even when legacy outcome is ok', { truncated: true }, 'truncated'],
  ['reported failure', { outcome: 'error' }, 'failed'],
  ['unfinished tool turn', { messages: [{ role: 'assistant', stopReason: 'toolUse' }] }, 'unknown'],
  ['no assistant response', { messages: [] }, 'unknown'],
  ['old response does not complete a new turn', { sinceIndex: 1 }, 'unknown'],
]) test(name, () => assert.equal(collect(changes).completion, expected));

test('per-request peak includes cache but never adds requests or earlier turns', () => {
  const previous = { role: 'assistant', usage: { input: 999999 } };
  const e = collect({ sinceIndex: 1, previousMessageAtStart: previous, messages: [
    previous,
    { role: 'assistant', provider: 'p', model: 'a', usage: { input: 1000, cacheRead: 2000, cacheWrite: 100 } },
    { role: 'toolResult', usage: { input: 999999 } },
    { role: 'assistant', provider: 'p', model: 'b', stopReason: 'stop', usage: { input: 4000 } },
  ] });
  assert.equal(e.maxObservedRequestInputTokens, 4000);
  assert.deepEqual(e.observedAssistantModels, ['p/a', 'p/b']);
});

test('missing usage stays unknown, and recovery does not reuse a stale message index', () => {
  assert.equal(collect({ messages: [{ role: 'assistant', stopReason: 'stop' }] }).maxObservedRequestInputTokens, undefined);
  const e = collect({ recoveryBranched: true });
  assert.equal(e.messageScope, 'history-boundary-unknown');
  assert.equal(e.maxObservedRequestInputTokens, undefined);
  assert.deepEqual(e.observedAssistantModels, []);
  assert.equal(e.completion, 'unknown');
});

test('automatic compaction invalidates the old boundary even without explicit recovery', () => {
  const e = collect({ sinceIndex: 1, previousMessageAtStart: { role: 'assistant', stopReason: 'stop' },
    messages: [{ role: 'user', content: 'compaction summary' },
      { role: 'assistant', stopReason: 'stop', usage: { input: 9000 } }] });
  assert.equal(e.messageScope, 'history-boundary-unknown');
  assert.equal(e.maxObservedRequestInputTokens, undefined);
  assert.equal(e.completion, 'unknown');
});

for (const [name, records] of [
  ['intentional answer-only replies', runs({ tokensIn: 4000 })],
  ['explicitly disabled tools', runs({ evidence: collect({ enabledTools: [] }) })],
  ['prose replies with tools available', runs({ evidence: collect() })],
  ['user cancellations', runs({ outcome: 'aborted' })],
  ['rate limits', runs({ outcome: 'error', errorMessage: '429: rate limit' })],
  ['connection failures with no usage', [{ ...base, tokensIn: 4096 }, ...runs({ outcome: 'error', errorMessage: 'Connection error.' })]],
  ['cumulative token differences', [{ ...base, tokensIn: 100000 }, ...runs({ outcome: 'error', tokensIn: 200000 })]],
]) test(`learner reports observations, not causal verdicts: ${name}`, () => {
  const p = analyze(records);
  assert.equal(p.length, 1);
  assert.deepEqual(Object.keys(p[0].change), ['observations']);
  assert.equal(p[0].change.observations.runs, records.length);
  assert.doesNotMatch(JSON.stringify(p), /Infinity|needs-imperative-prompts|servedContext|"avoid"/);
});

test('legacy rows keep missing evidence unknown; malformed rows cannot invent a verdict', () => {
  const p = analyze([...runs({}), null, {}, { ...base, outcome: 'garbage' }, { ...base, toolCalls: -1 }])[0];
  const o = p.change.observations;
  assert.equal(o.runs, 3);
  assert.equal(o.evidenceRuns, 0);
  assert.equal(o.completions.unknown, 3);
  assert.equal(o.unknownFinalEndpointRuns, 3);
  assert.deepEqual(o.enabledToolSetsAtEnd, []);
  assert.equal(o.maxObservedRequestInputTokens, undefined);
  assert.equal(analyze(runs({}, 2)).length, 0);
  const malformed = analyze(runs({ evidence: { version: 1, completion: 'response-finished', enabledToolsAtEnd: null } }));
  assert.equal(malformed[0].change.observations.evidenceRuns, 0);
});

test('snapshots distinguish cancellations, tool availability and final route coverage', () => {
  const records = [
    { ...base, evidence: collect({ baseUrl: 'http://localhost:8102/v1', enabledTools: [] }) },
    { ...base, toolCalls: 1, evidence: collect({ baseUrl: 'http://localhost:8102/v1' }) },
    { ...base, outcome: 'aborted', evidence: collect({ interrupted: true, baseUrl: 'http://localhost:8101/v1' }) },
    { ...base, evidence: { ...collect(), finalEndpointFingerprint: 'https://secret:password@example.test', maxObservedRequestInputTokens: Infinity } },
    { ...base, evidence: collect({ truncated: true, recoveryBranched: true }) },
  ];
  const o = analyze(records)[0].change.observations;
  assert.deepEqual(o.recordedOutcomes, { ok: 4, error: 0, aborted: 1 });
  assert.deepEqual(o.completions, { 'response-finished': 3, interrupted: 1, truncated: 1, failed: 0, unknown: 0 });
  assert.equal(o.turnsWithToolCalls, 1);
  assert.equal(o.turnsWithoutToolCalls, 4);
  assert.equal(o.finalEndpoints.length, 2);
  assert.equal(o.unknownFinalEndpointRuns, 2);
  assert.equal(o.maxObservedRequestInputTokens, 4000);
  assert.equal(o.attribution, 'final-selected-model');
  assert.deepEqual(o.enabledToolSetsAtEnd.map(s => s.runs).sort(), [1, 4]);
  assert.doesNotMatch(JSON.stringify(o), /secret|password|Infinity/);
});

test('tier notes separate errors and aborts without diagnosing model capacity', () => {
  const [note] = analyzeRouting([...runs({ tier: 'thinking', outcome: 'error' }), ...runs({ tier: 'thinking', outcome: 'aborted' })]);
  assert.match(note, /3 errors, 3 aborts, 6 without completion\/tool evidence/);
  assert.doesNotMatch(note, /too small|reduced toolset|mis-sized/);
});

test('applying observations is local, idempotent and preserves manual map judgments', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'under-learn-evidence-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const state = join(fixture, 'state');
  await mkdir(join(state, '.underclass'), { recursive: true });
  const mapFile = join(state, '.underclass', 'model-map.json');
  const original = { models: { 'fixture/fixture': { avoid: false, traits: ['manual-trait'], servedContext: 8192, notes: 'verified by the user' } },
    tiers: { normal: 'fixture/fixture' }, endpoints: { local: 'http://localhost:8102/v1' } };
  await writeFile(mapFile, JSON.stringify(original));
  const preload = join(fixture, 'isolate.mjs');
  await writeFile(preload, `import os from 'node:os';import {syncBuiltinESMExports} from 'node:module';os.homedir=()=>${JSON.stringify(state)};syncBuiltinESMExports();`);
  const code = `import {analyze,applyProposals} from ${JSON.stringify(pathToFileURL(join(dist, 'learn.js')).href)};
    const p=analyze(${JSON.stringify(runs({ evidence: collect() }))});
    console.log(JSON.stringify([applyProposals([]),applyProposals(p),applyProposals(p)]));`;
  const output = execFileSync(process.execPath, ['--import', preload, '--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(output), [0, 1, 0]);
  const actual = JSON.parse(await readFile(mapFile, 'utf8'));
  const { observations, ...entry } = actual.models['fixture/fixture'];
  assert.deepEqual(entry, original.models['fixture/fixture']);
  assert.deepEqual(actual.tiers, original.tiers);
  assert.deepEqual(actual.endpoints, original.endpoints);
  assert.equal(observations.runs, 3);
});
