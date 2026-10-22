import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDoctor } from '../dist/doctor.js';

test('doctor --offline never probes tier endpoints, explicit endpoints, or deep tool calling', { timeout: 30000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'under-doctor-offline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, '.underclass'));
  await writeFile(join(dir, '.underclass/model-map.json'), JSON.stringify({
    models: {}, endpoints: { fixture: 'https://must-not-contact.invalid/v1' },
    tiers: Object.fromEntries(['tiny', 'normal', 'thinking'].map(tier => [tier, { endpoint: 'fixture', model: 'test' }])),
  }));
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (...args) => {
    requests.push(args);
    throw new Error('offline doctor attempted network access');
  });
  const output = [];
  t.mock.method(console, 'log', (...args) => output.push(args.join(' ')));
  await runDoctor(dir, { offline: true, deep: true, baseUrl: 'https://also-must-not-contact.invalid/v1' });
  assert.deepEqual(requests, [], 'offline means no endpoint or tier probes');
  assert.match(output.join('\n'), /model map\s+loaded; reachability not probed \(--offline\)/);
  assert.doesNotMatch(output.join('\n'), /every tier is dead|live:/);
});
