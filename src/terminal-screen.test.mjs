import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { TerminalScreen } from './test-support/terminal-screen.mjs';
import { ActivityStore } from '../dist/activity.js';
import { ActivityTerminal } from '../dist/activity-terminal.js';
import { PasteInput, attachMultilinePaste } from '../dist/repl-input.js';

test('streamed output never scrolls footer copies into history; wrapped backspace preserves cursor and input', async (t) => {
  const prior = process.env.TERM; process.env.TERM = 'xterm-256color';
  const screen = new TerminalScreen(50, 18);
  const output = Object.assign(new EventEmitter(), { isTTY: true, columns: 50, rows: 18, write(s) { screen.write(s); return true; } });
  const store = new ActivityStore(); store.start('main', 'main', 'working');
  const footer = new ActivityTerminal(store, output); footer.start(true);
  for (let n = 0; n < 40; n++) {
    output.write(`Transcript line ${n}\n`);
    store.update('main', { tokens: n }); footer.refresh();
  }
  assert.equal(screen.history.filter((line) => /danger mode|tokens/.test(line)).length, 0);
  assert.equal(screen.text().split('danger mode').length - 1, 1);
  assert.match(screen.text(), /Transcript line 39/);
  const source = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const input = new PasteInput(source);
  const rl = createInterface({ input, output, terminal: true, prompt: '' });
  const editor = attachMultilinePaste(input, rl, undefined, (editing) => footer.setEditing(editing));
  source.pipe(input);
  t.after(() => {
    footer.stop(); editor.close(); rl.close(); source.destroy(); input.destroy();
    if (prior === undefined) delete process.env.TERM; else process.env.TERM = prior;
  });
  const answer = editor.question('_> ');
  const typed = 'abcde'.repeat(15);
  source.write(typed); source.write('\x7f\x7f');
  await new Promise(setImmediate);
  const before = [screen.x, screen.y];
  store.update('main', { tokens: 1234 }); footer.refresh();
  assert.deepEqual([screen.x, screen.y], before, 'footer paint must preserve the input cursor');
  // A width resize used to scroll the entire existing footer into transcript.
  output.columns = 49;
  output.emit('resize');
  footer.refresh();
  assert.equal(screen.text().split('danger mode').length - 1, 1, 'one footer after resize');
  assert.match(screen.text(), /danger mode/);
  source.write('XY\r');
  assert.equal(await answer, typed.slice(0, -2) + 'XY');
  assert.ok(screen.y <= screen.bottom, 'input remains inside the output region');
  assert.equal(screen.history.filter((line) => /danger mode/.test(line)).length, 0);
});

test('height resize clears the old footer without scrolling it into history', (t) => {
  const prior = process.env.TERM; process.env.TERM = 'xterm-256color';
  const screen = new TerminalScreen(80, 24);
  const output = Object.assign(new EventEmitter(), { isTTY: true, columns: 80, rows: 24, write(s) { screen.write(s); return true; } });
  const store = new ActivityStore(); store.start('main', 'main', 'working');
  const footer = new ActivityTerminal(store, output); footer.start(true);
  t.after(() => { footer.stop(); if (prior === undefined) delete process.env.TERM; else process.env.TERM = prior; });
  for (const rows of [22, 26, 20]) {
    screen.rows = rows; screen.bottom = Math.min(screen.bottom, rows - 1); screen.y = Math.min(screen.y, rows - 1);
    screen.lines.length = rows;
    for (let n = 0; n < rows; n++) screen.lines[n] ??= Array(screen.cols).fill(' ');
    output.rows = rows; output.emit('resize'); footer.refresh();
    assert.equal(screen.text().split('danger mode').length - 1, 1);
    assert.ok(screen.y <= screen.bottom);
    for (let n = 0; n < 25; n++) output.write('transcript\n');
    assert.equal(screen.history.filter(line => /danger mode/.test(line)).length, 0);
  }
});
