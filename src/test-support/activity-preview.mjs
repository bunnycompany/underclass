// Interactive fixture for terminal QA. All rows below are explicitly DEMO data.
// node packages/under/src/test-support/activity-preview.mjs
import { createInterface } from 'node:readline/promises';
import { ActivityStore } from '../../dist/activity.js';
import { ActivityTerminal } from '../../dist/activity-terminal.js';
const store = new ActivityStore();
store.start('main', 'main', 'demo');
store.start('poller', 'general-purpose', 'Writing run9-poll.sh boot poller');
store.start('columns', 'general-purpose', 'Adding sender columns to query_messages');
store.start('lanes', 'general-purpose', 'Wiring lanes() routes into server.py');
store.update('poller', { shells: 1, artifacts: [
  { name: 'daybreak-wiki', url: 'https://daybreak-wiki.spell.host/' },
  { name: 'sixty-days-of-glass', url: 'https://sixty-days-of-glass.spell.host/' },
] });
console.log('Activity preview — simulated agents and links. Type /quit to exit.');
const terminal = new ActivityTerminal(store);
terminal.start();
let n = 100;
const timer = setInterval(() => {
  store.update('poller', { tokens: n += 31, estimated: true });
  store.update('columns', { tokens: n * 2, estimated: true });
  store.update('lanes', { tokens: n * 3, estimated: true });
}, 200);
const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: '' });
try {
  while (true) {
    terminal.prompt();
    const line = await rl.question('under> ');
    if (line === '/quit') break;
    console.log(`Received: ${line}`);
  }
} finally { clearInterval(timer); terminal.stop(); rl.close(); }
