// No model or external service: a real raw-mode REPL with an uncooperative task.
import { createInterface } from 'node:readline';
import { createInterruptHandler } from '../../dist/interrupt.js';
import { PasteInput } from '../../dist/repl-input.js';
import { ActivityTerminal } from '../../dist/activity-terminal.js';
import { ActivityStore } from '../../dist/activity.js';
import { LiveRepl } from '../../dist/live-repl.js';

const store = new ActivityStore(); store.start('main', 'main', 'test task');
const footer = new ActivityTerminal(store); footer.start(true);
const input = new PasteInput(process.stdin);
const live = new LiveRepl(footer);
const rl = createInterface({ input, output: live.output, terminal: true });
live.attach(rl);
rl.once('close', () => live.close());
const interrupt = createInterruptHandler({
  isBusy: () => true,
  abort: () => new Promise(() => {}),
  notify: message => process.stdout.write(message + '\n'),
  exit: () => {
    rl.close(); footer.stop();
    process.stdout.write('\x1b[?2004l\x1b[0m\x1b[r');
    process.stdin.setRawMode(false);
    process.exit(130);
  },
});
rl.on('SIGINT', interrupt); process.on('SIGINT', interrupt);
process.stdin.pipe(input);
process.stdout.write('\x1b[?2004hREADY\n');
