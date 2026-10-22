// Public single-package export gate. No model calls, install changes or publication.
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
const root=dirname(dirname(fileURLToPath(import.meta.url)));
const pkg=JSON.parse(readFileSync(join(root,'package.json')));
assert.equal(pkg.version,'0.0.1-alpha.2');
assert.equal(pkg.publishConfig.tag,'alpha');
assert.equal(pkg.engines.node,'>=22.19.0');
assert.deepEqual(pkg.bin,{under:'dist/index.js'});
assert.equal(pkg.scripts.postinstall,'node scripts/postinstall.mjs');
assert(pkg.files.includes('scripts/postinstall.mjs'));
assert.equal(pkg.workspaces,undefined);
const lock=JSON.parse(readFileSync(join(root,'package-lock.json')));
assert.equal(lock.packages[''].version,pkg.version);
assert.equal(lock.packages[''].name,pkg.name);
assert(!Object.keys(lock.packages).some(p=>p.startsWith('packages/')), 'Monorepo lock leaked into export');
assert(!Object.values(lock.packages).some(p=>p.link || /^(?:file:|link:)/.test(p.resolved??'')), 'Lock contains local dependencies');
for(const file of ['README.md','research/terminal-jepa/README.md']) {
  const readme=readFileSync(join(root,file),'utf8');
  for(const [,ref] of readme.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    if(!/^(?:https?:|#)/.test(ref)) assert(existsSync(resolve(dirname(join(root,file)),ref.split('#')[0])),`Broken ${file} link: ${ref}`);
  }
}
assert.deepEqual(readdirSync(join(root,'research/terminal-jepa')).sort(),['README.md','result-2026-10-15.json']);
const aggregate=JSON.parse(readFileSync(join(root,'research/terminal-jepa/result-2026-10-15.json')));
assert.equal(aggregate.complete,true);
assert.deepEqual(Object.keys(aggregate).sort(),['schema','complete','purpose','provenance','sample','limitations','cells','contextComparisons','orderSensitivity','ambiguityControls','latency'].sort());
function rejectRaw(value) {
  if(!value || typeof value!=='object') return;
  for(const [key,child] of Object.entries(value)) {
    assert(!/^(?:sessionId|caseId|incidentId|cwd|prompt|output|observation|messages|packets|labels|raw|transcript)$/i.test(key),`Raw research field: ${key}`);
    rejectRaw(child);
  }
}
rejectRaw(aggregate);
function walk(dir) { return readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(join(dir,e.name)):e.isFile()?[join(dir,e.name)]:[]); }
const rules=[
  ['personal path', /\/Users\/(?!(?:example|user|foo)(?:\/|\b))[A-Za-z0-9._-]+/],
  ['non-placeholder local hostname', /(?<![A-Za-z0-9_.-])(?!(?:my-mac|gpu-box|example|opts|env)\.local\b)[A-Za-z0-9][A-Za-z0-9-]*\.local\b/i],
  ['credential-shaped content', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/],
];
let scanned=0;
for(const file of [...walk(join(root,'src')),...walk(join(root,'dist')),...walk(join(root,'site')),...walk(join(root,'research')),...walk(join(root,'scripts')),...walk(join(root,'.github')),join(root,'README.md'),join(root,'CHANGELOG.md')]) {
  // This exact literal is a deliberate noncredential in an exfiltration regression.
  const body=readFileSync(file,'utf8').replaceAll('sk-REAL-USER-SECRET-should-never-leave-for-attacker','SYNTHETIC_TEST_KEY');
  for(const [name,rule] of rules) assert(!rule.test(body),`${name}: ${file.slice(root.length+1)} (matched value withheld)`);
  scanned++;
}
for(const file of ['dist/index.js','dist/danger.js','dist/data/providers.json','dist/shell/plugin.zsh','dist/workflows/overnight.mjs','dist/build-info.json','README.md','LICENSE']) assert.ok(existsSync(join(root,file)),file);
for(const [file,prefix] of [['index.js',[]],['danger.js',[]]]) {
  const r=spawnSync(process.execPath,[join(root,'dist',file),...prefix,'--version'],{encoding:'utf8',timeout:5000,env:{...process.env,UNDER_NO_UPDATE_CHECK:'1',UNDER_NO_TELEMETRY:'1'}});
  assert.equal(r.status,0,r.stderr); assert.match(r.stdout,/0\.0\.1-alpha\.2/);
}
for(const file of ['index.ts','danger.ts','acp.ts','config.ts','provenance.ts']) {
  const source=readFileSync(join(root,'src',file),'utf8');
  assert.equal(source.match(/(?:const VERSION|const UNDER_VERSION) = "([^"]+)"/)[1],pkg.version,file);
}
console.log(`Public version, lock isolation, README links, assets and offline entry points verified; ${scanned} files passed limited privacy patterns (not a comprehensive secret audit)`);
