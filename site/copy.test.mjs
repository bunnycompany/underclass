import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createHash } from 'node:crypto';

const html = fs.readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
const headers = fs.readFileSync(new URL('./_headers', import.meta.url), 'utf8');

test('every inline script is allowed by its exact CSP hash, without unsafe-inline', () => {
  assert.equal(scripts.length, 1);
  assert.doesNotMatch(headers, /unsafe-inline|unsafe-eval/);
  for (const script of scripts) assert.ok(headers.includes(`'sha256-${createHash('sha256').update(script).digest('base64')}'`));
});

function setup(clipboard, code = null) {
  const events = {}, attributes = {}, resets = [];
  const button = { textContent: '', setAttribute: (k, v) => { attributes[k] = v; }, addEventListener: (k, fn) => { events[k] = fn; } };
  const pre = { textContent: '$ npm install -g underclass@alpha', querySelector: () => code,
    appendChild: b => { pre.textContent += b.textContent; } };
  vm.runInNewContext(scripts[0], { document: { querySelectorAll: () => [pre], createElement: () => button },
    navigator: { clipboard }, setTimeout: fn => resets.push(fn) });
  return { click: events.click, button, attributes, resets };
}

test('repeated copies contain only the command, never the button label or shell prompt', async () => {
  const copied = [], s = setup({ writeText: async t => copied.push(t) });
  await s.click(); await s.click();
  assert.deepEqual(copied, ['npm install -g underclass@alpha', 'npm install -g underclass@alpha']);
  assert.equal(s.button.textContent, 'copied');
  assert.equal(s.button.type, 'button');
  assert.equal(s.attributes['aria-label'], 'Copy command');
  s.resets[0](); assert.equal(s.button.textContent, 'copy');
});

test('code blocks preserve multiline commands and handle clipboard unavailability', async () => {
  let copied;
  const code = { textContent: '$ first\n$ second' }, s = setup({ writeText: async t => { copied = t; } }, code);
  await s.click(); assert.equal(copied, 'first\nsecond');
  for (const clipboard of [undefined, { writeText: async () => { throw Error('denied'); } }]) {
    const failure = setup(clipboard);
    await failure.click(); assert.equal(failure.button.textContent, 'select & copy');
  }
});
