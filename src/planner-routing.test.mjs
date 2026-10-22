import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { shouldPlanTask } = await import(process.env.UNDER_DIST
  ? pathToFileURL(join(process.env.UNDER_DIST, 'planner.js')).href : '../dist/planner.js');
const base={hasPrompt:true,hasTarget:true,hasPlanningTier:false,routedTier:'thinking',inWorkflow:false};
test('normal/thinking tier fallback does not opt into an extra planner',()=>{
  assert.equal(shouldPlanTask(base),false);
});
test('explicit planning role enables automatic planning only outside workflows',()=>{
  assert.equal(shouldPlanTask({...base,hasPlanningTier:true}),true);
  assert.equal(shouldPlanTask({...base,hasPlanningTier:true,inWorkflow:true}),false);
  assert.equal(shouldPlanTask({...base,hasPlanningTier:true,routedTier:'normal'}),false);
});
test('explicit plan/no-plan keep their intentional behavior',()=>{
  assert.equal(shouldPlanTask({...base,explicit:true}),true);
  assert.equal(shouldPlanTask({...base,explicit:true,inWorkflow:true}),true);
  assert.equal(shouldPlanTask({...base,explicit:false,hasPlanningTier:true}),false);
  assert.equal(shouldPlanTask({...base,explicit:true,hasTarget:false}),false);
  assert.equal(shouldPlanTask({...base,explicit:true,hasPrompt:false}),false);
});
