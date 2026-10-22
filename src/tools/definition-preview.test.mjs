import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, symlink, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { previewDefinition, definitionPreviews } from '../../dist/tools/definition-preview.js';

test('long leading Python docs are elided while factory code retains exact source coordinates', () => {
  const lines = ['def Widget(name):', '    """Factory documentation.', ...Array(100).fill('    Long descriptive prose.'),
    '    """', '    return make(name, WidgetImplementation)', '', '# next factory', 'def Next():', '    return unrelated()'];
  const preview = previewDefinition(lines, 1, true);
  assert.equal(preview.docstringOmitted, true);
  assert.deepEqual(preview.lines, [{ line: 104, text: '    return make(name, WidgetImplementation)' }]);
});

test('only verified standalone leading docstrings are removed; executable strings stay visible', () => {
  for (const body of ['    value = """keep this value"""', '    b"""not a docstring"""',
    '    """doc"""; execute()', '    """unterminated']) {
    const preview = previewDefinition(['def Widget():', body, '    return value'], 1, true);
    assert.equal(preview.docstringOmitted, false, body);
    assert.equal(preview.lines[0].text, body);
  }
  const nested = previewDefinition(['def Widget():', '    x = 1', '    """later literal"""', '    return x'], 1, true);
  assert.equal(nested.docstringOmitted, false);
  assert.match(nested.lines[1].text, /later literal/);
});

test('raw and unicode docs, comments and escaped delimiters preserve source semantics', () => {
  for (const prefix of ['r', 'u', '']) {
    const lines = ['class Widget:', '    # comment', `    ${prefix}'''doc`, "    escaped \\''' inside", "    ''' # end",
      '    def run(self):', '        return 42', 'class Next:', '    pass'];
    const preview = previewDefinition(lines, 1, true);
    assert.equal(preview.docstringOmitted, true);
    assert.deepEqual(preview.lines.map((row) => row.line), [2, 6, 7]);
  }
});

test('ambiguous multiline headers and other languages use bounded raw context', () => {
  const py = ['def Widget(', '    value,', '):', '    """visible docs"""', '    return value'];
  assert.equal(previewDefinition(py, 1, true).docstringOmitted, false);
  assert.match(previewDefinition(py, 1, true).lines[2].text, /visible docs/);
  const js = ['function Widget() {', '  const x = """;', ...Array(15).fill('  doWork();')];
  const preview = previewDefinition(js, 1, false);
  assert.equal(preview.lines.length, 6);
  assert.equal(preview.docstringOmitted, false);
  assert.equal(previewDefinition(['def Widget():', '    ' + 'x'.repeat(500)], 1, true).lines[0].text.length, 419);
});

test('unverified very long docs do not consume unbounded scans or hide source', () => {
  const preview = previewDefinition(['def Widget():', '    """doc', ...Array(300).fill('    prose'), '    """',
    '    return target()'], 1, true);
  assert.equal(preview.docstringOmitted, false);
  assert.equal(preview.lines.length, 6);
  assert.equal(preview.lines[0].line, 2);
});

test('preview reads are fresh, checkout-local and bounded across bytes and definitions', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'under-preview-'));
  const outside = await mkdtemp(join(tmpdir(), 'under-preview-outside-'));
  t.after(async () => { await rm(cwd, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); });
  await writeFile(join(cwd, 'factory.py'), 'def Widget():\n    return FIRST\n');
  const row = { file: 'factory.py', line: 1, text: 'def Widget():' };
  assert.equal((await definitionPreviews([row], cwd)).get('factory.py:1').lines[0].text, '    return FIRST');
  await writeFile(join(cwd, 'factory.py'), 'def Widget():\n    return SECOND\n');
  assert.equal((await definitionPreviews([row], cwd)).get('factory.py:1').lines[0].text, '    return SECOND');
  await writeFile(join(cwd, 'factory.py'), '\n\ndef Widget():\n    return SECOND\n');
  assert.equal((await definitionPreviews([row], cwd)).size, 0, 'stale declaration cannot attach to unrelated source');
  await writeFile(join(outside, 'private.py'), 'def Secret():\n    return PRIVATE\n');
  await symlink(join(outside, 'private.py'), join(cwd, 'escape.py'));
  await mkdir(join(cwd, 'directory.py'));
  const unsafe = [{ file: 'escape.py', line: 1, text: 'def Secret():' },
    { file: join(outside, 'private.py'), line: 1, text: 'def Secret():' },
    { file: 'missing.py', line: 1, text: 'def Missing():' }, { file: 'directory.py', line: 1, text: 'def Directory():' }];
  assert.equal((await definitionPreviews(unsafe, cwd)).size, 0);
  await writeFile(join(cwd, 'huge.py'), '#'.repeat(262_145) + '\ndef Later():\n    return LATER\n');
  assert.equal((await definitionPreviews([{ file: 'huge.py', line: 2, text: 'def Later():' }], cwd)).size, 0);
  const lines = [], rows = [];
  for (let n = 0; n < 30; n++) {
    rows.push({ file: 'many.py', line: lines.length + 1, text: `def Item${n}():` });
    lines.push(`def Item${n}():`, ...Array(6).fill('    ' + 'x'.repeat(300)));
  }
  await writeFile(join(cwd, 'many.py'), lines.join('\n'));
  const bounded = await definitionPreviews(rows, cwd);
  assert.ok(bounded.size > 0 && bounded.size <= 20);
  assert.ok([...bounded.values()].reduce((sum, preview) => sum + JSON.stringify(preview).length, 0) <= 12_000);
  const separate = [];
  for (let n = 0; n < 10; n++) {
    const file = `file${n}.py`;
    await writeFile(join(cwd, file), 'def Item():\n    return 1\n');
    separate.push({ file, line: 1, text: 'def Item():' });
  }
  assert.equal((await definitionPreviews(separate, cwd)).size, 8);
  assert.equal((await definitionPreviews([row], join(cwd, 'missing-directory'))).size, 0);
});
