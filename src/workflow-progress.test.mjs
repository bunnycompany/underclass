import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkflowRuntime } from '../dist/workflow/runtime.js';
import { activities } from '../dist/activity.js';
import { activityLines } from '../dist/activity-terminal.js';

function hooks(t) {
  const prior = new Set(activities.entries.keys());
  t.after(() => {
    for (const id of activities.entries.keys()) if (!prior.has(id)) activities.entries.delete(id);
  });
  return new WorkflowRuntime({ ctx: {}, concurrency: 2 }).hooks({}, () => {});
}

test('workflow parallel exposes a real batch denominator before the last task settles', async (t) => {
  const h = hooks(t);
  let finish;
  const waiting = new Promise((resolve) => { finish = resolve; });
  h.phase('portfolio audit');
  const work = h.parallel([async () => 'first', async () => waiting]);
  await new Promise((resolve) => setImmediate(resolve));
  const row = [...activities.entries.values()].find((r) => r.label === 'portfolio audit');
  assert.equal(row.status, 'running');
  assert.equal(row.step, 1);
  assert.equal(row.stepTotal, 2);
  assert.match(activityLines(activities, 120).join('\n'), /1\/2/);
  finish('second');
  assert.deepEqual(await work, ['first', 'second']);
  assert.equal(row.status, 'done');
  assert.equal(row.step, 2);
});

test('pipeline progress counts settled items, not skipped stages as successful work', async (t) => {
  const h = hooks(t);
  let visited = [];
  const results = await h.pipeline([1, 2], async (value) => {
    if (value === 2) throw new Error('fixture failure');
    return value;
  }, async (value) => { visited.push(value); return value * 2; });
  assert.deepEqual(results, [2, null]);
  assert.deepEqual(visited, [1]);
  const row = [...activities.entries.values()].find((r) => r.label === 'workflow pipeline');
  assert.equal(row.stepTotal, 2);
  assert.equal(row.step, 2);
  assert.equal(row.status, 'failed');
  assert.match(row.task, /1 failed/);
});
