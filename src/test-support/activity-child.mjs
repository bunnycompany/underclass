import { writeSync } from 'node:fs';
writeSync(3, JSON.stringify({ task: 'Writing the boot poller', tokens: 17, estimated: true, shells: 1 }) + '\n');
process.stdout.write('answer stays clean');
if (process.argv.includes('--hang')) setInterval(() => {}, 1000);
else setTimeout(() => writeSync(3, JSON.stringify({ tokens: 43, estimated: false, shells: 0,
  artifacts: [{ name: 'poller', url: 'https://poller.spell.host/' }] }) + '\n'), 150);
