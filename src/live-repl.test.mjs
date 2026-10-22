import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { TerminalScreen } from './test-support/terminal-screen.mjs';
import { LiveRepl, inputViewport } from '../dist/live-repl.js';
import { ActivityTerminal } from '../dist/activity-terminal.js';
import { ActivityStore } from '../dist/activity.js';

test('live input stays anchored and editable while assistant output scrolls', async (t) => {
  const priorTerm = process.env.TERM; process.env.TERM = 'xterm-256color';
  t.after(() => { if (priorTerm === undefined) delete process.env.TERM; else process.env.TERM = priorTerm; });
  const screen = new TerminalScreen(50, 20);
  const output = Object.assign(new EventEmitter(), { isTTY: true, columns: 50, rows: 20,
    write(text) { screen.write(text); return true; } });
  const original = output.write;
  const footer = new ActivityTerminal(new ActivityStore(), output); footer.start(true);
  const live = new LiveRepl(footer, output, output);
  const source = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const rl = createInterface({ input: source, output: live.output, terminal: true, prompt: '_> ' });
  live.attach(rl);
  t.after(() => { rl.close(); live.close(); footer.stop(); source.destroy(); });
  source.write('follow up draft');
  await new Promise(setImmediate);
  for (let i = 0; i < 30; i++) output.write(`assistant output ${i}\n`);
  assert.match(screen.text(), /_> follow up draft/);
  assert.match(screen.text(), /assistant output 29/);
  assert.equal(screen.y, footer.outputBottom);
  source.write('\x7f\x7f');
  await new Promise(setImmediate);
  assert.equal(rl.line, 'follow up dra');
  assert.match(screen.text(), /_> follow up dra/);
  assert.equal(screen.history.filter((line) => /danger mode|follow up draft/.test(line)).length, 0);
  live.close();
  assert.equal(output.write, original);
});

test('long input uses a bounded horizontal viewport without changing the buffer', () => {
  const draft = 'abcdefghijklmnopqrstuvwxyz'.repeat(10);
  const view = inputViewport('_> ', draft, draft.length, 40);
  assert.ok(view.text.startsWith('‹'));
  assert.ok(view.text.length < 40);
  assert.ok(view.column >= 1 && view.column <= 39);
  assert.equal(inputViewport('_> ', 'abc', 1, 80).column, 5);
});
