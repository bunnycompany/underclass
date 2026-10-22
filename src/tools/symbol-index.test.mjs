import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { symbolIndex, SymbolIndex } from '../../dist/tools/symbol-index.js';
import { searchLines } from '../../dist/tools/search-runner.js';

test('definitions and calls work through the real grep fallback', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'under-symbol-grep-'));
  const index = new SymbolIndex((pattern, dir, glob) => searchLines(pattern, dir, glob, 'grep'));
  try {
    writeFileSync(join(cwd, 'sample.py'), 'class Alpha:\n    pass\ndef Beta(value):\n    return Alpha()\nBeta(1)\n');
    const definitions = await index.findDefinitions('Alpha|Beta', cwd, '*.py');
    assert.deepEqual(definitions.map(({ line }) => line), [1, 3]);
    const calls = await index.findCallSites('Beta', cwd, '*.py');
    assert.deepEqual(calls.map(({ line }) => line), [5]);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('failed definition and call searches throw instead of caching no matches', async () => {
  let failing = true;
  const index = new SymbolIndex(() => failing
    ? { output: '', error: 'search subprocess timed out', degraded: true }
    : { output: 'sample.py:1:def Beta():\n', error: null, degraded: true });
  await assert.rejects(index.findDefinitions('Beta', '/fixture'), /timed out/);
  await assert.rejects(index.findCallSites('Beta', '/fixture'), /timed out/);
  failing = false;
  assert.equal((await index.findDefinitions('Beta', '/fixture')).length, 1);
});

test('a definition batch uses only three literal-safe scans and caches the whole result', async () => {
  const patterns = [];
  const index = new SymbolIndex((pattern) => {
    patterns.push(pattern);
    return { output: 'sample.py:1:class Alpha:\nsample.py:3:def Beta(value):\n', error: null, degraded: false };
  });
  const found = await index.findDefinitions('Alpha|Beta|Gamma|Alpha', '/fixture');
  assert.equal(patterns.length, 3);
  assert.ok(patterns.every((pattern) => pattern.includes('(Alpha|Beta|Gamma)')));
  assert.deepEqual(found.map((row) => row.line), [1, 3]);
  await index.findDefinitions('Alpha|Beta|Gamma|Alpha', '/fixture');
  assert.equal(patterns.length, 3);
  await index.findDefinitions('Literal.Dot|Name[0]', '/fixture');
  assert.ok(patterns.slice(3).every((pattern) => pattern.includes('(Literal\\.Dot|Name\\[0\\])')));
});

test('definition search batches pipe-separated exact symbols', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'under-symbol-index-'));
  writeFileSync(join(cwd, 'sample.py'), [
    'class Alpha:',
    '    pass',
    '',
    'def Beta(value):',
    '    return value',
    '',
    'class Unrequested:',
    '    pass',
  ].join('\n'));
  try {
    const found = await symbolIndex.findDefinitions(' Alpha | Beta | Alpha ', cwd, '*.py');
    assert.deepEqual(found.map(({ text }) => text.trim()), ['class Alpha:', 'def Beta(value):']);
  } finally {
    symbolIndex.invalidate(cwd);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('definition search accepts batched names with declaration prefixes and grouping', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'under-symbol-index-'));
  writeFileSync(join(cwd, 'sample.py'), 'class Alpha:\n    pass\n\ndef Beta(value):\n    return value\n');
  try {
    for (const query of ['class (Alpha|def Beta)', 'class Alpha|def Beta', '(Alpha|Beta)']) {
      const found = await symbolIndex.findDefinitions(query, cwd, '*.py');
      assert.deepEqual(found.map(({ text }) => text.trim()), ['class Alpha:', 'def Beta(value):']);
    }
  } finally {
    symbolIndex.invalidate(cwd);
    rmSync(cwd, { recursive: true, force: true });
  }
});
