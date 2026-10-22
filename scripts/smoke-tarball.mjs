// Install the tested tarball into an empty local prefix, then test its own files.
// No HOME override, global install, model request, build, or publication.
// Lifecycle scripts stay disabled unless --with-install-scripts is explicit.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json')));
const { values, positionals } = parseArgs({ allowPositionals: true,
  options: { 'with-install-scripts': { type: 'boolean', default: false } } });
assert(positionals.length <= 1, 'Usage: smoke-tarball.mjs [--with-install-scripts] [candidate.tgz]');
const withInstallScripts = values['with-install-scripts'];
const tarball = fs.realpathSync(path.resolve(positionals[0] ?? path.join(root, `${pkg.name}-${pkg.version}.tgz`)));
assert(fs.statSync(tarball).isFile(), 'Provide the packed candidate tarball');
const requestedAuditRoot = path.resolve(process.env.PUBLIC_RELEASE_AUDIT_DIR ?? path.join(root, '.underclass'));
fs.mkdirSync(requestedAuditRoot, { recursive: true });
// npm can misidentify the project when macOS /tmp and /private/tmp are mixed.
const auditRoot = fs.realpathSync(requestedAuditRoot);
const prefix = fs.mkdtempSync(path.join(auditRoot, 'tarball-smoke-'));
const env = { ...process.env, UNDER_NO_UPDATE_CHECK: '1', UNDER_NO_TELEMETRY: '1', UNDER_NO_ACTIVITY: '1' };
const checks = [];
function run(label, binary, argv, cwd = prefix, timeout = 20000) {
  const r = spawnSync(binary, argv, { cwd, env, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 });
  fs.writeFileSync(path.join(prefix, `${label}.log`), `${r.stdout ?? ''}${r.stderr ?? ''}`);
  assert.equal(r.status, 0, `${label}: ${r.error?.message ?? r.stderr ?? 'failed'}`);
  checks.push(label);
  return r.stdout;
}
const listing = run('tar-contents', 'tar', ['-tzf', tarball]);
const entries = listing.trim().split('\n');
assert(entries.every(p => p.startsWith('package/') && !p.split('/').includes('..')), 'Unexpected tar path');
assert(!entries.some(p => /(?:^|\/)(?:src|node_modules|\.git|\.underclass|bench|site)\//.test(p) || /(?:\.test\.mjs|\.map)$/.test(p)), 'Source, tests, maps or local state in package');
const installArgs = ['install', '--prefix', prefix,
  withInstallScripts ? '--ignore-scripts=false' : '--ignore-scripts',
  '--no-audit', '--no-fund', '--save-exact', tarball];
run('clean-install', process.platform === 'win32' ? 'npm.cmd' : 'npm', installArgs, prefix, 180000);
const installed = path.join(prefix, 'node_modules', pkg.name);
assert(!fs.lstatSync(installed).isSymbolicLink(), 'Installed package must not link to checkout');
assert.equal(JSON.parse(fs.readFileSync(path.join(installed, 'package.json'))).version, pkg.version);
for (const asset of ['index.js', 'danger.js', 'build-info.json', 'data/providers.json', 'shell/plugin.zsh', 'workflows/review.mjs', 'workflows/understand.mjs', 'workflows/overnight.mjs']) {
  assert(fs.existsSync(path.join(installed, 'dist', asset)), `Missing ${asset}`);
}
const entry = path.join(installed, 'dist/index.js');
const expectedBuild = JSON.parse(fs.readFileSync(path.join(root, 'dist/build-info.json'))).id;
const version = run('version', process.execPath, [entry, '--version']);
assert(version.includes(pkg.version) && version.includes(expectedBuild), 'Installed version/build drift');
run('help', process.execPath, [entry, '--help']);
run('danger-version', process.execPath, [entry, 'danger', '--version']);
run('danger-help', process.execPath, [entry, 'danger', '--help']);
const workflows = run('workflow-list', process.execPath, [entry, 'workflow', '--list']);
for (const name of ['review', 'understand', 'overnight']) assert(workflows.includes(name), `Missing workflow ${name}`);
run('workflow-dry-run', process.execPath, [entry, 'workflow', 'review', '--dry-run', '--allow-sleep']);
run('sdk-import', process.execPath, ['--input-type=module', '-e', "await import('@earendil-works/pi-coding-agent'); console.log('SDK import passed')"], installed);
run('dependency-tree', process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ls', '--all', '--prefix', prefix]);
const report = { version: pkg.version, buildId: expectedBuild, node: process.version, prefix, tarball,
  sha256: createHash('sha256').update(fs.readFileSync(tarball)).digest('hex'), checks,
  cleanInstall: true, installArgs,
  dependencyLifecycleScripts: withInstallScripts ? 'enabled' : 'disabled',
  defaultNpmInstallCertified: withInstallScripts,
  certificationScope: { node: process.version, platform: process.platform, arch: process.arch,
    install: 'local tarball into an empty prefix; offline smoke only' },
  globalInstall: false, homeOverridden: false,
  limitations: [withInstallScripts
    ? 'normal dependency lifecycle behavior checked only for this local platform/runtime and resolved dependency set'
    : 'clean dependency install used --ignore-scripts; default npm install lifecycle behavior is not certified',
    'offline CLI/assets/SDK checks; no live inference, clipboard or cross-platform certification'] };
fs.writeFileSync(path.join(prefix, 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
