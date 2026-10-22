import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { startStubEndpoint } from './test-support/stub-endpoint.mjs';

const entry = process.env.UNDER_DIST ? join(process.env.UNDER_DIST, 'index.js') : fileURLToPath(new URL('../dist/index.js', import.meta.url));

test('local model-map route gets factual context, preserves explicit resume, and exposes /context without inference', { timeout: 30_000 }, async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'under-context-wire-'));
  const state = join(fixture, 'state');
  const cwd = join(fixture, 'project');
  await mkdir(join(state, '.underclass'), { recursive: true });
  await mkdir(cwd);
  const stub = await startStubEndpoint({ contextLength: 131072, replyText: 'Acknowledged the stated context.',
    modelIds: ['stub-model', 'stub-alternate'] });
  t.after(async () => { await stub.close(); await rm(fixture, { recursive: true, force: true }); });
  await writeFile(join(state, '.underclass/model-map.json'), JSON.stringify({
    endpoints: { local: stub.baseUrl }, tiers: { normal: {endpoint:'local', model:'stub-model'}, thinking:{endpoint:'local',model:'stub-model'} },
    models: {'custom/stub-model':{traits:['needs-imperative-prompts']}},
  }));
  await writeFile(join(state, '.underclass/preferences.md'), '- This fixture is a user-owned release test.\n');
  // Isolate only Node's home lookup, never mutate HOME or read real auth/state.
  const preload = join(fixture, 'isolate.mjs');
  await writeFile(preload, `import os from 'node:os';import {syncBuiltinESMExports} from 'node:module';os.homedir=()=>${JSON.stringify(state)};syncBuiltinESMExports();`);
  async function run(args, interactive = false, workflow = false) {
    const child = spawn(process.execPath, ['--import', preload, entry, '--api-key', 'none', ...(workflow ? ['--tools', 'read'] : ['--no-tools']), ...args], { cwd, env: {
      ...process.env, UNDER_NO_UPDATE_CHECK:'1', UNDER_NO_TELEMETRY:'', UNDER_NO_EGRESS_NOTICE:'1', UNDER_ALLOW_NO_TOOLS:'1',
      DANGER_API_KEY:'', UNDERCLASS_API_KEY:'', OPENAI_API_KEY:'', OPENROUTER_API_KEY:'', UNDER_FREE:'0', PI_OFFLINE:'1',
      UNDERCLASS_LMSTUDIO_BASE:interactive === 'switch' ? stub.baseUrl : 'http://127.0.0.1:1/v1', UNDERCLASS_OLLAMA_BASE:'http://127.0.0.1:1/v1',
      UNDER_WORKFLOW_DEPTH:workflow?'1':'',
    }, stdio:['pipe','pipe','pipe'] });
    let out='', err='', sent=false;
    child.stdout.on('data', b => { out+=b; });
    child.stderr.on('data', b => {
      err+=b;
      if(interactive && !sent && err.includes('under →')) {
        sent=true;
        if (interactive === 'switch') child.stdin.end('Explain the first concept.\n/model lmstudio/stub-alternate\nExplain the next concept.\n/quit\n');
        else child.stdin.write('/context\n');
      }
      if(interactive === true && err.includes('Continue this directory')) child.stdin.end('/quit\n');
    });
    if(!interactive) child.stdin.end();
    const deadline=setTimeout(()=>child.kill('SIGKILL'), 10_000);
    const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
    clearTimeout(deadline);
    assert.equal(code,0,err);
    return {out,err};
  }
  await run(['--', 'Remember fixture-marker for this conversation.']);
  assert.equal(stub.state.requests.length,1);
  const first=stub.state.requests[0];
  const system=first.messages.filter(m=>m.role==='system'||m.role==='developer').map(m=>JSON.stringify(m.content)).join('\n');
  assert.match(system,/started fresh: no previous conversation/);
  assert.match(system,/No shell tool is enabled/);
  assert.match(system,/user-owned release test/);
  assert.match(system,/## Known model guidance/,'ordinary model-specific guidance remains enabled');
  assert.equal(first.model,'stub-model');
  assert.ok(!first.tools?.length);
  await run(['--continue', '--', 'What was the marker?']);
  assert.equal(stub.state.requests.length,2);
  assert.ok(stub.state.requests[1].messages.some(m=>m.role==='user'&&JSON.stringify(m.content).includes('fixture-marker')));
  assert.match(JSON.stringify(stub.state.requests[1].messages), /2 messages from this session's selected history branch/);
  await run(['--', 'Investigate the context boundary and explain the next diagnostic step.']);
  assert.equal(stub.state.requests.length,3,'thinking-tier route without a planning tier must not make an extra planner request');
  assert.equal(stub.state.requests[2].stream,true,'the single request must be the real agent stream');
  const diagnostic=await run([], true);
  assert.match(diagnostic.err,/History: 0 messages loaded at launch/);
  assert.match(diagnostic.err,/Tools: none/);
  assert.match(diagnostic.err,/preferences\.md/);
  assert.equal(stub.state.requests.length,3,'/context must not send a prompt or start model inference');
  await run(['--', 'Investigate this repository and return a plan as JSON. Do not edit files.'], false, true);
  assert.equal(stub.state.requests.length,4,'workflow phase must not invoke an additional planner');
  const phase = stub.state.requests[3];
  const phaseSystem = phase.messages.filter(m=>m.role==='system'||m.role==='developer').map(m=>JSON.stringify(m.content)).join('\n');
  assert.match(phaseSystem,/## Workflow phase contract/);
  assert.match(phaseSystem,/Enabled tools for this phase: read/);
  assert.doesNotMatch(phaseSystem,/## Repository repair|## Non-interactive run|## Known model guidance/);
  assert.equal(phase.tools.length,1);
  assert.equal(phase.tools[0].function.name,'read');
  // Telemetry is isolated in the fixture, and reflects the actual enabled tool
  // scope. A normal answer-only turn is not a tool failure or verified success.
  const records = (await readFile(join(state, '.underclass/runs.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(records.length, 4);
  assert.deepEqual(records.map(r => r.evidence.enabledToolsAtEnd), [[], [], [], ['read']]);
  assert.ok(records.every(r => r.evidence.completion === 'response-finished'));
  assert.ok(records.every(r => /^sha256:[a-f0-9]{64}$/.test(r.evidence.finalEndpointFingerprint)));
  assert.ok(records.every(r => r.evidence.maxObservedRequestInputTokens === 4000));
  assert.ok(records.every(r => r.toolCalls === 0 && r.evidence.taskSuccess === undefined));
  const switchedRun = await run([], 'switch');
  assert.deepEqual(stub.state.requests.slice(4).map(r => r.model), ['stub-model', 'stub-alternate'], switchedRun.err);
  const switched = (await readFile(join(state, '.underclass/runs.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse).slice(4);
  assert.deepEqual(switched.map(r => r.model), ['stub-model', 'stub-alternate']);
  assert.deepEqual(switched.map(r => r.provider), ['custom', 'lmstudio']);
  assert.deepEqual(switched.map(r => r.evidence.observedAssistantModels), [['custom/stub-model'], ['lmstudio/stub-alternate']]);
});
