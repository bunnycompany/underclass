import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { commandText, checkCommand, retrieve, searchTerms } from '../../dist/shell/hunch.js';
import { constraintIssues } from '../../dist/shell/command-words.js';

test('find verification checks explicit units and abstains on complex semantics', () => {
  assert.equal(constraintIssues('files modified in the past 23 minutes', 'find . -mmin -1380').length, 1);
  assert.deepEqual(constraintIssues('files modified in the last 2 hours', 'find . -mmin -120'), []);
  assert.equal(constraintIssues('files bigger than 48 KiB', 'find . -size +48c').length, 1);
  assert.deepEqual(constraintIssues('files bigger than 48 KiB', 'find . -size +49152c'), []);
  assert.deepEqual(constraintIssues('files bigger than 48 KiB', 'find . -size +48k'), []);
  assert.deepEqual(constraintIssues('files modified recently', 'find . -mmin -60'), []);
  assert.deepEqual(constraintIssues('files in the last 23 minutes', "find . -name '-mmin -1380'"), []);
  assert.deepEqual(constraintIssues('files in the last 23 minutes', 'find . ! -mmin +23'), []);
  assert.deepEqual(constraintIssues('files in the last 23 minutes', 'find . -mmin -23 | sort'), []);
  assert.deepEqual(constraintIssues('exclude files changed in the last 23 minutes', 'find . -mmin +23'), []);
});

test('single-command extraction preserves substitutions and rejects multiline output', () => {
  assert.equal(commandText('```zsh\necho `pwd`\n```'), 'echo `pwd`');
  assert.equal(commandText('echo "a b"'), 'echo "a b"');
  assert.throws(() => commandText('echo ok\nrm something'), /single command/);
  assert.throws(() => commandText('\x1b[2Jecho ok'), /single command/);
});

test('validation checks syntax and installed commands without executing the proposal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'under-hunch-check-'));
  try {
    assert.deepEqual(await checkCommand('echo test', dir), []);
    assert.ok((await checkCommand('under_nonexistent_928327', dir)).some((s) => s.includes('not installed')));
    assert.ok((await checkCommand('echo "unfinished', dir)).some((s) => s.includes('syntax')));
    assert.deepEqual(await checkCommand('touch marker', dir), []);
    const { existsSync } = await import('node:fs');
    assert.equal(existsSync(join(dir, 'marker')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('FTS retrieval can rank a relevant common example above irrelevant overrides', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'under-hunch-bank-'));
  const bank = join(dir, 'bank.db');
  try {
    execFileSync('sqlite3', [bank, `CREATE VIRTUAL TABLE bank USING fts5(question,answer,source);
      INSERT INTO bank VALUES ('find files modified recently','find . -mmin -60','tldr-common');
      INSERT INTO bank VALUES ('show calendar recently','cal','override');
      INSERT INTO bank VALUES ('copy text','pbcopy','tldr-osx');`]);
    const examples = await retrieve('find files modified recently', bank);
    assert.equal(examples[0].answer, 'find . -mmin -60');
    assert.deepEqual(await retrieve('the a an', bank), []);
    assert.ok(searchTerms('locate folders changed recently').includes('directories'));
    await retrieve("find '); DROP TABLE bank; --", bank);
    assert.ok((await retrieve('copy text', bank)).length);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
