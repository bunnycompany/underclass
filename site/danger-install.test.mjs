import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./danger-install.sh', import.meta.url));

// Every executable is a fixture: no installs, shell edits, or model requests.
const mock = `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const c = JSON.parse(process.env.FIXTURE);
const tool = path.basename(process.argv[1]), args = process.argv.slice(2);
fs.appendFileSync(c.log, JSON.stringify({ tool, args, noSetup: process.env.UNDER_NO_SETUP }) + '\\n');
if (tool === 'node' && args[0] === '-e') {
  const [major, minor] = (c.nodeVersion ?? '22.19.0').split('.').map(Number);
  process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1);
}
if (tool === 'npm' && args[0] === 'install') process.exit(c.installExit ?? 0);
if (tool === 'npm' && args.join(' ') === 'prefix -g') {
  console.log(c.prefix);
  process.exit(0);
}
if (tool === 'under') {
  if (args.join(' ') === '--version') {
    console.log('under 0.0.1-alpha.2');
    process.exit(c.underExit ?? 0);
  }
  if (args.join(' ') === 'danger --version') {
    console.log('danger 0.0.1-alpha.2');
    process.exit(c.dangerExit ?? 0);
  }
  if (args.join(' ') === 'setup --shell') process.exit(c.setupExit ?? 0);
}
console.error('Unexpected fixture command:', tool, args);
process.exit(97);
`;

function runInstaller(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'danger-install-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin'), prefix = path.join(root, 'prefix with spaces');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
  const file = path.join(root, 'mock.mjs'), log = path.join(root, 'calls.jsonl');
  fs.writeFileSync(file, mock, { mode: 0o755 });
  fs.writeFileSync(log, '');
  for (const name of ['node', 'npm', 'danger', 'brew', 'sudo', 'curl', 'nvm']) {
    if (name !== options.missingTool) fs.symlinkSync(file, path.join(bin, name));
  }
  if (!options.missingUnder) fs.symlinkSync(file, path.join(prefix, 'bin/under'));
  const env = { PATH: bin, SHELL: options.shell ?? '/bin/zsh', FIXTURE: JSON.stringify({ prefix, log, ...options }) };
  if (options.noSetup !== undefined) env.UNDER_NO_SETUP = options.noSetup;
  const result = spawnSync('/bin/sh', [script], {
    cwd: root, env, encoding: 'utf8', input: '', detached: true,
    timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  const output = result.stdout + result.stderr;
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  assert.ok(calls.every(c => ['node', 'npm', 'under'].includes(c.tool)), output);
  assert.ok(calls.filter(c => c.tool === 'under').every(c =>
    ['--version', 'danger --version', 'setup --shell'].includes(c.args.join(' '))), output);
  assert.ok(calls.filter(c => c.tool === 'npm' && c.args[0] === 'install')
    .every(c => c.noSetup === '1'), "npm's setup hook must wait for version verification");
  return { ...result, output, calls };
}

const underCalls = result => result.calls.filter(c => c.tool === 'under').map(c => c.args);
const installs = result => result.calls.filter(c => c.tool === 'npm' && c.args[0] === 'install').map(c => c.args);
const success = result => assert.equal(result.status, 0, result.output);

test('danger installer tracks alpha and sets up shell only after both version checks', t => {
  const result = runInstaller(t);
  success(result);
  assert.deepEqual(installs(result), [['install', '-g', '--no-fund', '--no-audit', 'underclass@alpha']]);
  assert.deepEqual(underCalls(result), [['--version'], ['danger', '--version'], ['setup', '--shell']]);
  assert.match(result.output, /Open a new terminal, then type `_` or `danger`/);
  assert.match(result.output, /One-time model connection is still needed: run `under setup`/);
  assert.doesNotMatch(result.output, /danger init|new zsh session/);
});

test('danger installer shell setup failure gives a retry without claiming helpers are ready', t => {
  const result = runInstaller(t, { setupExit: 1 });
  success(result);
  assert.deepEqual(underCalls(result), [['--version'], ['danger', '--version'], ['setup', '--shell']]);
  assert.match(result.output, /shell setup did not finish\. Retry: under setup --shell/);
  assert.match(result.output, /One-time model connection is still needed/);
  assert.doesNotMatch(result.output, /Open a new terminal/);
});

test('danger installer UNDER_NO_SETUP=1 skips shell setup but still verifies', t => {
  const result = runInstaller(t, { noSetup: '1' });
  success(result);
  assert.deepEqual(underCalls(result), [['--version'], ['danger', '--version']]);
  assert.match(result.output, /Shell setup skipped \(UNDER_NO_SETUP=1\)/);
  assert.match(result.output, /Enable it later with: under setup --shell/);
  assert.doesNotMatch(result.output, /Open a new terminal/);
});

test('danger installer UNDER_NO_SETUP=0 allows setup after suppressing the npm hook', t => {
  const result = runInstaller(t, { noSetup: '0', nodeVersion: '24.0.0', shell: '/bin/bash' });
  success(result);
  const setup = result.calls.filter(c => c.tool === 'under' && c.args[0] === 'setup');
  assert.equal(setup.length, 1);
  assert.deepEqual(setup[0].args, ['setup', '--shell']);
  assert.equal(setup[0].noSetup, '0');
  assert.match(result.output, /Open a new terminal, then type `_` or `danger`/);
});

for (const options of [{ nodeVersion: '21.9.0' }, { nodeVersion: '22.18.0' }, { missingTool: 'node' }, { missingTool: 'npm' }]) {
  test(`danger installer prerequisite failure: ${JSON.stringify(options)}`, t => {
    const result = runInstaller(t, options);
    assert.equal(result.status, 1, result.output);
    assert.deepEqual(installs(result), []);
    assert.deepEqual(underCalls(result), []);
    if (options.missingTool === 'npm') {
      assert.match(result.output, /normally ships with Node/);
    } else {
      assert.match(result.output, />=22\.19/);
      assert.match(result.output, /brew (?:install|upgrade) node/);
      assert.match(result.output, /nodejs\.org|nvm install 22/);
    }
  });
}

test('danger installer failed npm install stops and explains global prefix permissions', t => {
  const result = runInstaller(t, { installExit: 1 });
  assert.equal(result.status, 1, result.output);
  assert.deepEqual(installs(result), [['install', '-g', '--no-fund', '--no-audit', 'underclass@alpha']]);
  assert.deepEqual(underCalls(result), []);
  assert.match(result.output, /Do NOT reach for sudo/);
  assert.match(result.output, /npm config set prefix ~\/.npm-global/);
  assert.match(result.output, /export PATH=~\/.npm-global\/bin:\$PATH/);
});

for (const options of [{ underExit: 1 }, { dangerExit: 1 }]) {
  test(`danger installer verification failure prevents setup: ${JSON.stringify(options)}`, t => {
    const result = runInstaller(t, options);
    assert.equal(result.status, 1, result.output);
    assert.deepEqual(underCalls(result), options.underExit ? [['--version']] : [['--version'], ['danger', '--version']]);
    assert.match(result.output, /version verification failed/);
    assert.doesNotMatch(result.output, /Open a new terminal/);
  });
}

test('danger installer missing installed binary prevents setup', t => {
  const result = runInstaller(t, { missingUnder: true });
  assert.equal(result.status, 1, result.output);
  assert.deepEqual(underCalls(result), []);
  assert.match(result.output, /not executable\. Check your npm prefix/);
});

for (const shell of ['/usr/bin/fish', '']) {
  test(`danger installer unsupported or unknown shell avoids a readiness claim: ${JSON.stringify(shell)}`, t => {
    const result = runInstaller(t, { shell });
    success(result);
    assert.deepEqual(underCalls(result), [['--version'], ['danger', '--version'], ['setup', '--shell']]);
    assert.match(result.output, /Shell helpers support Bash\/Zsh/);
    assert.match(result.output, /One-time model connection is still needed/);
    assert.doesNotMatch(result.output, /Open a new terminal/);
  });
}
