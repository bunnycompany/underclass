// Model-free recovery regressions: real temporary git repositories and stub agents.
// UNDER_DIST=/absolute/isolated/dist node --test packages/under/src/overnight-recovery.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dist = process.env.UNDER_DIST
  ? pathToFileURL(resolve(process.env.UNDER_DIST) + '/')
  : new URL('../dist/', import.meta.url);
const { runWorkflow } = await import(new URL('workflow/index.js', dist));
const overnightSource = readFileSync(new URL('workflows/overnight.mjs', dist), 'utf8');
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
const answer = (summary = 'saved the change') => JSON.stringify({ summary, confidence: 'high' });
const plan = (count = 1, stepOptions = {}) => ({
  endStateWellDefined: true,
  steps: Array.from({ length: count }, (_, i) => ({ label: `step ${i + 1}`, prompt: `Implement step ${i + 1}`, ...stepOptions })),
  preflightQuestions: [],
});

function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'under-overnight-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'core.hooksPath', '/dev/null');
  git(dir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, '.gitignore'), '.underclass/\n');
  writeFileSync(join(dir, 'README.md'), 'base\n');
  writeFileSync(join(dir, 'verify.mjs'), "import assert from 'node:assert/strict'; import fs from 'node:fs'; assert.equal(fs.readFileSync('fixed.txt','utf8'),'ok');\n");
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'fixture baseline');
  return dir;
}

function runner(decomposition, work) {
  const calls = [];
  let workCalls = 0;
  return {
    calls,
    get workCalls() { return workCalls; },
    async run(task) {
      calls.push(task);
      const text = task.prompt.startsWith('Decompose this task')
        ? JSON.stringify(decomposition)
        : await work(task, ++workCalls);
      return { text, stderr: '', truncated: false };
    },
  };
}

// Top-level node:test cases run serially; always restore process-global cwd/env.
async function run(dir, agentRunner, options = {}) {
  const before = process.cwd();
  const previousVerify = process.env.UNDER_WORKFLOW_VERIFY_COMMAND;
  process.chdir(dir);
  process.env.UNDER_WORKFLOW_VERIFY_COMMAND = options.verify ?? 'node verify.mjs';
  try {
    return await runWorkflow({
      source: overnightSource, repoDir: dir, runner: agentRunner,
      args: { task: 'recovery fixture', land: 'none' },
      usage: () => ({ tokensIn: 0, tokensOut: 0 }), transientRetries: 0,
      ...options,
    });
  } finally {
    process.chdir(before);
    if (previousVerify === undefined) delete process.env.UNDER_WORKFLOW_VERIFY_COMMAND;
    else process.env.UNDER_WORKFLOW_VERIFY_COMMAND = previousVerify;
  }
}

const digest = report => readFileSync(report.value.digest, 'utf8').trim().split('\n').map(JSON.parse);
const done = report => digest(report).filter(row => row.status === 'done' && row.label.startsWith('step '));

test('explicit failure preserves partial value and completed agent records', async t => {
  const dir = repo(t);
  const report = await runWorkflow({
    source: "export const meta={name:'failure',description:'fixture'}; const value=await agent('survey'); return fail('verification failed',{completed:0,value});",
    repoDir: dir, runner: runner(plan(), () => 'survey evidence'), usage: () => ({ tokensIn: 0, tokensOut: 0 }),
  });
  assert.equal(report.error, 'verification failed');
  assert.deepEqual(report.value, { completed: 0, value: 'survey evidence' });
  assert.equal(report.agents[0].status, 'ok');
});

test('real CLI exits 1 for explicit failure with partial JSON and 0 for ordinary returned data', t => {
  const dir = repo(t);
  const script = join(dir, 'failure.mjs');
  for (const failing of [true, false]) {
    writeFileSync(script, `export const meta={name:'failure',description:'fixture'}; return ${failing ? "fail('verification failed',{completed:0})" : "{error:'ordinary user data',completed:1}"};`);
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('index.js', dist)), 'workflow', script, '--allow-sleep', '--json'], {
      cwd: dir, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, UNDER_NO_TELEMETRY: '1', UNDER_NO_ACTIVITY: '1' },
    });
    assert.equal(result.status, failing ? 1 : 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.value.completed, failing ? 0 : 1);
    assert.equal(report.error, failing ? 'verification failed' : undefined);
  }
});

test('real overnight CLI refuses missing task with nonzero status and a retained value', t => {
  const dir = repo(t);
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('index.js', dist)), 'workflow', 'overnight', '--args', '{}', '--verify', 'true', '--allow-sleep', '--json'], {
    cwd: dir, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, UNDER_NO_TELEMETRY: '1', UNDER_NO_ACTIVITY: '1' },
  });
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.error, 'no task given');
  assert.equal(report.value.error, 'no task given');
  assert.equal(report.agents.length, 0);
});

test('failed checkpoint verification marks the report failed and preserves its worktree and digest', async t => {
  const dir = repo(t);
  const stub = runner(plan(), task => { writeFileSync(join(task.cwd, 'fixed.txt'), 'wrong'); return answer(); });
  const report = await run(dir, stub);
  assert.equal(stub.workCalls, 2);
  assert.ok(report.agents.every(a => a.status === 'ok'));
  assert.match(report.error, /did not pass verification after a retry/);
  assert.equal(report.value.completed, 0);
  assert.equal(report.value.landed.status, 'skipped');
  assert.ok(existsSync(report.value.worktree));
  assert.equal(readFileSync(join(report.value.worktree, 'fixed.txt'), 'utf8'), 'wrong');
  assert.equal(digest(report).find(row => row.label === 'step 1').status, 'failed');
});

test('failed final verification marks the report failed even when a step-specific check passed', async t => {
  const dir = repo(t);
  const stub = runner(plan(1, { verify: 'test -f fixed.txt' }), task => {
    writeFileSync(join(task.cwd, 'fixed.txt'), 'wrong'); return answer();
  });
  const report = await run(dir, stub);
  assert.equal(report.value.completed, 1);
  assert.equal(report.value.landed.status, 'blocked');
  assert.match(report.error, /final verify.*failed/);
  assert.ok(existsSync(report.value.worktree));
});

test('blocked landing is a failure and leaves the verified work available', async t => {
  const dir = repo(t);
  writeFileSync(join(dir, 'README.md'), 'user work\n');
  const report = await run(dir, runner(plan(), task => {
    writeFileSync(join(task.cwd, 'fixed.txt'), 'ok'); return answer();
  }), { args: { task: 'recovery fixture', land: 'merge' } });
  assert.equal(report.value.completed, 1);
  assert.equal(report.value.landed.status, 'blocked');
  assert.match(report.error, /uncommitted/);
  assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), 'user work\n');
  assert.ok(existsSync(report.value.worktree));
});

test('an explicitly unlanded verified run remains successful', async t => {
  const dir = repo(t);
  const report = await run(dir, runner(plan(), task => {
    writeFileSync(join(task.cwd, 'fixed.txt'), 'ok'); return answer();
  }));
  assert.equal(report.error, undefined);
  assert.equal(report.value.completed, 1);
  assert.equal(report.value.landed.status, 'skipped');
  assert.match(report.value.landed.detail, /land=none/);
});

for (const [afterRepair, failure] of [[false, 'reporting error'], [true, 'reporting error'], [true, 'Connection error.'], [true, 'malformed'], [true, 'empty']]) test(`a lost answer ${afterRepair ? 'after verification repair' : 'on the initial attempt'} (${failure}) is recovered from git and verified`, async t => {
  const dir = repo(t);
  const stub = runner(plan(), (task, n) => {
    if (afterRepair && n === 1) { writeFileSync(join(task.cwd, 'fixed.txt'), 'wrong'); return answer(); }
    writeFileSync(join(task.cwd, 'fixed.txt'), 'ok');
    // Commit before the failure, exercising the same lost-final-answer boundary.
    git(task.cwd, 'add', '-A');
    git(task.cwd, 'commit', '-m', 'worker finished');
    if (failure === 'malformed') return 'not a STEP_RESULT';
    if (failure === 'empty') return '';
    throw new Error(failure === 'reporting error' ? 'reporting call died' : failure);
  });
  const report = await run(dir, stub, { args: { task: 'recovery fixture', land: 'merge' } });
  assert.equal(report.error, undefined);
  assert.equal(report.value.completed, 1);
  assert.equal(report.value.stopped, null);
  assert.equal(report.value.landed.status, 'merged');
  assert.equal(stub.workCalls, afterRepair ? 2 : 1);
  assert.equal(readFileSync(join(dir, 'fixed.txt'), 'utf8'), 'ok');
  assert.equal(report.agents.at(-1).status, 'failed');
  const row = done(report)[0];
  assert.equal(row.verify, 'passed');
  assert.equal(row.commits, afterRepair ? 2 : 1);
  assert.equal(row.confidence, 'medium');
  assert.match(row.summary, /answer lost/);
});

for (const error of ['Connection error.', '404: No endpoints found for retired/model']) test(`overnight does not replay external effects after ${error}`, async t => {
  const dir = repo(t);
  const external = join(dir, '.underclass', 'external-effect.txt');
  const stub = runner(plan(), () => {
    const count = existsSync(external) ? Number(readFileSync(external, 'utf8')) : 0;
    writeFileSync(external, String(count + 1));
    throw new Error(error);
  });
  const report = await run(dir, stub, { verify: 'true', transientRetries: 2, transientBackoffMs: 0, fallbackModels: ['backup/model'] });
  assert.equal(readFileSync(external, 'utf8'), '1');
  assert.equal(stub.workCalls, 1);
  assert.equal(report.value.completed, 0);
  assert.ok(report.error);
  assert.equal(report.agents.at(-1).recoveryNeeded, true);
  assert.equal(git(report.value.worktree, 'status', '--porcelain'), '');
});

test('a lost repair answer with failing verification is not recovered', async t => {
  const dir = repo(t);
  const stub = runner(plan(), (task, n) => {
    writeFileSync(join(task.cwd, 'fixed.txt'), n === 1 ? 'wrong' : 'still wrong');
    if (n === 2) throw new Error('reporting call died');
    return answer();
  });
  const report = await run(dir, stub);
  assert.match(report.error, /did not pass verification/);
  assert.equal(report.value.completed, 0);
  assert.equal(stub.workCalls, 2);
  assert.equal(done(report).length, 0);
});

test('a failed call with a clean git tree is not retried even when verification passes', async t => {
  const dir = repo(t);
  let externalEffects = 0;
  const stub = runner(plan(), () => { externalEffects++; throw new Error('reporting call died after an external effect'); });
  const report = await run(dir, stub, { verify: 'true' });
  assert.equal(externalEffects, 1);
  assert.equal(stub.workCalls, 1);
  assert.equal(report.value.completed, 0);
  assert.match(report.error, /failed without a verified committed result/);
  assert.equal(report.value.landed.status, 'skipped');
});

for (const selfCommit of [false, true]) test(`resume verifies three cached ${selfCommit ? 'self-committed' : 'auto-committed'} checkpoints and reaches unfinished step four`, async t => {
  const dir = repo(t);
  const decomposition = plan(4);
  decomposition.steps.forEach((step, i) => { step.verify = `test -f step-${i + 1}.txt`; });
  const verify = 'test -f step-1.txt && test -f step-2.txt && test -f step-3.txt && test -f step-4.txt';
  const first = await run(dir, runner(decomposition, (task, n) => {
    if (n === 4) throw new Error('reporting call died before step four');
    writeFileSync(join(task.cwd, `step-${n}.txt`), 'ok');
    if (selfCommit) { git(task.cwd, 'add', '-A'); git(task.cwd, 'commit', '-m', `step ${n}`); }
    return answer(`saved step ${n}`);
  }), { verify });
  assert.equal(first.value.completed, 3);
  assert.ok(first.error);
  for (const record of first.agents.slice(1, 4)) assert.ok(record.checkpoint?.head);
  const before = git(first.value.worktree, 'rev-parse', 'HEAD');
  const resumedRunner = runner(decomposition, task => {
    assert.match(task.prompt, /Your step \(4\/4\)/);
    writeFileSync(join(task.cwd, 'step-4.txt'), 'ok');
    return answer('saved step 4');
  });
  const resumed = await run(dir, resumedRunner, { verify, resumeFromRunId: first.runId });
  assert.equal(resumed.error, undefined);
  assert.equal(resumed.value.completed, 4);
  assert.equal(resumedRunner.calls.length, 1, 'only the unfinished worker should execute');
  assert.equal(git(resumed.value.worktree, 'rev-list', '--count', `${before}..HEAD`), '1');
  const rows = done(resumed).slice(-4);
  for (const row of rows.slice(0, 3)) {
    assert.equal(row.replayed, true);
    assert.equal(row.commits, 0, 'a cached checkpoint is not a new commit');
    assert.ok(row.checkpoint);
    assert.equal(row.confidence, 'high');
    assert.equal(row.openQuestion, '');
  }
  assert.equal(rows[3].replayed, false);
  assert.equal(rows[3].commits, 1);
  const never = { run() { throw new Error('completed checkpoints should all replay'); } };
  const again = await run(dir, never, { verify, resumeFromRunId: resumed.runId });
  assert.equal(again.error, undefined);
  assert.equal(again.value.completed, 4);
  assert.ok(done(again).slice(-4).every(row => row.replayed && row.commits === 0));
});

test('cached no-op answers still count as low confidence', async t => {
  const dir = repo(t);
  const first = await run(dir, runner(plan(3), () => answer()), { verify: 'true' });
  assert.match(first.error, /three low-confidence/);
  const replay = await run(dir, { run() { throw new Error('no-op answers are cached'); } }, { verify: 'true', resumeFromRunId: first.runId });
  assert.match(replay.error, /three low-confidence/);
  assert.ok(done(replay).slice(-3).every(row => row.confidence === 'low' && row.replayed && !row.checkpoint));
});

test('a cached checkpoint absent from the current worktree is executed again', async t => {
  const dir = repo(t);
  const first = await run(dir, runner(plan(), task => { writeFileSync(join(task.cwd, 'fixed.txt'), 'ok'); return answer(); }));
  // Keep the original branch/commit; move only this test's checkout to a fresh branch.
  git(first.value.worktree, 'checkout', '-b', 'replacement', 'main');
  const stub = runner(plan(), task => { writeFileSync(join(task.cwd, 'fixed.txt'), 'ok'); return answer(); });
  const replay = await run(dir, stub, { resumeFromRunId: first.runId });
  assert.equal(replay.error, undefined);
  assert.equal(stub.workCalls, 1);
  const row = done(replay).at(-1);
  assert.equal(row.replayed, false);
  assert.equal(row.commits, 1);
});

test('a verification repair on resume bypasses an earlier cached unsuccessful repair', async t => {
  const dir = repo(t);
  const first = await run(dir, runner(plan(), task => { writeFileSync(join(task.cwd, 'fixed.txt'), 'wrong'); return answer(); }));
  assert.ok(first.error);
  const stub = runner(plan(), task => {
    assert.match(task.prompt, /did not pass verification/);
    writeFileSync(join(task.cwd, 'fixed.txt'), 'ok'); return answer();
  });
  const resumed = await run(dir, stub, { resumeFromRunId: first.runId });
  assert.equal(resumed.error, undefined);
  assert.equal(resumed.value.completed, 1);
  assert.equal(stub.workCalls, 1);
});

test('parallel per-call metadata stays attached to its own answer and failure', async t => {
  const dir = repo(t);
  const report = await runWorkflow({
    source: `export const meta={name:'metadata',description:'fixture'};
      return await parallel(['slow','fast','broken'].map(label=>()=>agentWithRecord(label,{label})));`,
    repoDir: dir, usage: () => ({ tokensIn: 0, tokensOut: 0 }),
    runner: { async run(task) {
      if (task.prompt === 'slow') await new Promise(resolve => setTimeout(resolve, 15));
      if (task.prompt === 'broken') throw new Error('fixture failure');
      return { text: task.prompt, stderr: '', truncated: false };
    } },
  });
  assert.deepEqual(report.value.map(out => [out.value, out.record.label, out.record.status, out.replayed]), [
    ['slow', 'slow', 'ok', false], ['fast', 'fast', 'ok', false], [null, 'broken', 'failed', false],
  ]);
});
