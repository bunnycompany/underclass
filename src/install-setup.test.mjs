import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const dist = new URL('../dist/', import.meta.url);
const {automaticSetupAllowed, installShellSetup, removeShellSetup} = await import(new URL('install-setup.js', dist));
const entry = fileURLToPath(new URL('index.js', dist));
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";

function fixture(t, shell = '/bin/bash') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'under-setup-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  // Treat these as data, never executable shell syntax.
  const home = path.join(root, "new user's $HOME `text` $(text) folder");
  fs.mkdirSync(home);
  return {home, shell, zdotdir:'', entry};
}
function shellRun(opts, command, before = '') {
  const script = path.join(opts.home, '.underclass/shell/commands.sh');
  const env = {...process.env, PATH:'/usr/bin:/bin', UNDER_NO_UPDATE_CHECK:'1', UNDER_NO_TELEMETRY:'1'};
  delete env.DANGER_HOME; delete env.DANGER_PLUGIN_LOADED; delete env.UNDERCLASS_SHELL_READY;
  const args = opts.shell.endsWith('zsh') ? ['-f', '-i', '-c'] : ['--noprofile', '--norc', '-i', '-c'];
  const result = spawnSync(opts.shell, [...args, `${before}\n. ${quote(script)}\neval ${quote(command)}`], {env, encoding:'utf8', timeout:10000});
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

test('npm setup is global-user-only, never a dependency, CI or sudo side effect', () => {
  assert.equal(automaticSetupAllowed({npm_config_global:'true'}, 501), true);
  for (const extra of [{npm_config_global:'false'}, {CI:'1'}, {CONTINUOUS_INTEGRATION:'true'}, {UNDER_NO_SETUP:'1'}, {SUDO_USER:'someone'}]) {
    assert.equal(automaticSetupAllowed({npm_config_global:'true', ...extra}, 501), false);
  }
  assert.equal(automaticSetupAllowed({}, 501), false);
  assert.equal(automaticSetupAllowed({npm_config_global:'true'}, 0), false);
});

test('local/workspace lifecycle runs without a build and does not import or configure anything', t => {
  const opts = fixture(t);
  const lifecycle = path.join(opts.home, 'postinstall.mjs');
  fs.copyFileSync(new URL('../scripts/postinstall.mjs', import.meta.url), lifecycle);
  const result = spawnSync(process.execPath, [lifecycle], {encoding:'utf8', env:{...process.env,npm_config_global:'false'}, timeout:5000});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout + result.stderr, '');
  assert.deepEqual(fs.readdirSync(opts.home), ['postinstall.mjs']);
});

test('global dependency lifecycle does not edit shells; direct global install opts out cleanly', t => {
  const opts = fixture(t);
  const script = fs.readFileSync(new URL('../scripts/postinstall.mjs', import.meta.url), 'utf8');
  for (const [suffix, extra] of [
    ['lib/node_modules/parent/node_modules/underclass/scripts', {}],
    ['lib/node_modules/underclass/scripts', {UNDER_NO_SETUP:'1'}],
    ['lib/node_modules/underclass/scripts', {CI:'1'}],
  ]) {
    const dir = path.join(opts.home, suffix);
    fs.mkdirSync(dir, {recursive:true});
    const lifecycle = path.join(dir, 'postinstall.mjs');
    fs.writeFileSync(lifecycle, script);
    const result = spawnSync(process.execPath, [lifecycle], {encoding:'utf8', env:{...process.env,npm_config_global:'true',...extra}, timeout:5000});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout + result.stderr, ''); // no missing-dist import either
  }
  assert.equal(fs.existsSync(path.join(opts.home, '.underclass')), false);
});

test('Bash gets idempotent, backed-up login and interactive setup without touching model preferences', t => {
  const opts = fixture(t);
  fs.writeFileSync(path.join(opts.home, '.bashrc'), '# keep me\n');
  const first = installShellSetup(opts);
  assert.equal(first.changed.length, 2);
  const before = first.files.map(file => fs.readFileSync(file, 'utf8'));
  assert.deepEqual(installShellSetup(opts).changed, []);
  assert.deepEqual(first.files.map(file => fs.readFileSync(file, 'utf8')), before);
  assert.equal(fs.readdirSync(opts.home).filter(name => name.startsWith('.bashrc.underclass-backup-')).length, 1);
  assert.equal(fs.existsSync(path.join(opts.home, '.underclass/model-map.json')), false);
  assert.equal(fs.existsSync(path.join(opts.home, '.underclass/login.json')), false);
  assert.equal(removeShellSetup(opts).length, 2);
  assert.equal(fs.readFileSync(path.join(opts.home, '.bashrc'), 'utf8').trim(), '# keep me');
  assert.equal(removeShellSetup(opts).length, 0);
});

test('Bash respects the existing login file rather than masking it with a new .bash_profile', t => {
  const opts = fixture(t);
  fs.writeFileSync(path.join(opts.home, '.profile'), '# profile\n');
  const result = installShellSetup(opts);
  assert(result.files.includes(path.join(opts.home, '.profile')));
  assert.equal(fs.existsSync(path.join(opts.home, '.bash_profile')), false);
});

test('custom ZDOTDIR is respected without writing a second home .zshrc', t => {
  const opts = fixture(t, '/bin/zsh');
  opts.zdotdir = path.join(opts.home, 'custom zsh');
  installShellSetup(opts);
  assert(fs.existsSync(path.join(opts.zdotdir, '.zshrc')));
  assert.equal(fs.existsSync(path.join(opts.home, '.zshrc')), false);
});

test('unsupported shells leave the entire supplied home untouched', t => {
  const opts = fixture(t, '/usr/bin/fish');
  assert.deepEqual(installShellSetup(opts), {shell:'fish', files:[], changed:[]});
  assert.deepEqual(fs.readdirSync(opts.home), []);
});

test('malformed managed blocks are not overwritten or guessed at', t => {
  const opts = fixture(t);
  const file = path.join(opts.home, '.bashrc');
  const body = '# >>> underclass setup >>>\n# personal config with missing end\n';
  fs.writeFileSync(file, body);
  assert.throws(() => installShellSetup(opts), /Incomplete underclass block/);
  assert.equal(fs.readFileSync(file, 'utf8'), body);
  assert.throws(() => removeShellSetup(opts), /Incomplete underclass block/);
  const nested = body + '# >>> underclass setup >>>\n# <<< underclass setup <<<\n';
  fs.writeFileSync(file, nested);
  assert.throws(() => installShellSetup(opts), /Incomplete underclass block/);
  assert.throws(() => removeShellSetup(opts), /Incomplete underclass block/);
  assert.equal(fs.readFileSync(file, 'utf8'), nested);
});

for (const shell of ['/bin/bash', '/bin/zsh']) {
  test(`${shell}: shortcuts run offline, keep arguments literal, and survive re-sourcing`, {skip:!fs.existsSync(shell)}, t => {
    const opts = fixture(t, shell);
    // Stub the target executable; real shell parsing, no real model or user HOME writes.
    const stub = path.join(opts.home, 'fixture.mjs');
    fs.writeFileSync(stub, 'console.log(JSON.stringify({args:process.argv.slice(2),identity:process.env.UNDER_IDENTITY}));');
    opts.entry = stub;
    installShellSetup(opts);
    const output = shellRun(opts, `_ 'two words' '$value'; . ${quote(path.join(opts.home, '.underclass/shell/commands.sh'))}; _ --help`);
    const rows = output.trim().split('\n').map(JSON.parse);
    assert.deepEqual(rows, [{args:['two words','$value'],identity:'_'}, {args:['--help'],identity:'_'}]);
  });
  test(`${shell}: pre-existing aliases/functions are not replaced`, {skip:!fs.existsSync(shell)}, t => {
    const opts = fixture(t, shell);
    installShellSetup(opts);
    const output = shellRun(opts, '_; danger; under', "alias _='printf existing-underscore'; danger() { printf existing-danger; }; alias under='printf existing-under'");
    assert.equal(output, 'existing-underscoreexisting-dangerexisting-under');
  });
  test(`${shell}: danger resolves to the shipped version without a global npm danger bin`, {skip:!fs.existsSync(shell)}, t => {
    const opts = fixture(t, shell);
    installShellSetup(opts);
    const output = shellRun(opts, 'danger --version');
    assert.match(output, /danger 0\.0\.1-alpha\.2/);
  });
}
