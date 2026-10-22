import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = name => fs.readFileSync(new URL(name, import.meta.url), 'utf8');
const text = content => content.replace(/<script>[\s\S]*?<\/script>/g, '')
  .replace(/<[^>]*>/g, ' ').replace(/`/g, '').replace(/\s+/g, ' ').trim();
const index = text(read('./index.html'));
const html = read('./releases.html');
const releases = text(html);
const current = text(html.slice(html.indexOf('<h2>0.0.1-alpha.2'), html.indexOf('<!-- ── the metric')));
const readme = text(read('./README.md'));

test('current copy keeps alpha.2 unpublished with SDK validation and the final artifact pending', () => {
  for (const copy of [index, current, readme]) {
    assert.match(copy, /candidate, not published/);
    assert.match(copy, /Full SDK upgrade validation is pending/);
    assert.match(copy, /final artifact is not yet frozen/);
    assert.doesNotMatch(copy, /ceff24f353ce|58e57c28c334|\b284\b|have not been repacked/);
    assert.doesNotMatch(copy, /\b[a-f0-9]{64}\b|all \d+ standalone release tests/);
  }
});

test('published npm and installer defaults remain alpha.1, separate from candidate setup', () => {
  assert.match(index, /@alpha and @latest still install alpha\.1/);
  assert.match(current, /npm install -g underclass@alpha still installs 0\.1\.0-alpha\.1/);
  assert.match(readme, /npm alpha and latest still resolve to 0\.1\.0-alpha\.1/);
  assert.match(index, /default remains the site's published 0\.1\.0-alpha\.1 tarball, not alpha\.2/);
  assert.match(current, /installer default also remains the published alpha\.1 tarball/);
  assert.match(readme, /install\.sh defaults to published 0\.1\.0-alpha\.1/);
  assert.match(index, /staged installer changes run offline under setup --shell after verification/);
  assert.match(readme, /danger-install\.sh continues to track underclass@alpha/);
  assert.match(readme, /no interactive endpoint setup starts without a terminal/);
});

test('onboarding evidence is specific to the tested environments, not a final release total', () => {
  for (const copy of [current, readme]) {
    assert.match(copy, /14 onboarding unit tests/);
    assert.match(copy, /real macOS Bash\/Zsh checks/);
    assert.match(copy, /real Linux x86_64 container with Node 22\.23\.2 and npm 10\.9\.8/);
    assert.match(copy, /covering global install, shell setup, commands, and undo/);
    assert.match(copy, /Both installers passed 34 mock tests/);
    assert.match(copy, /not a final release test total/);
  }
});

test('automatic setup claims are limited to direct global npm installs on macOS and Linux', () => {
  for (const copy of [index, current, readme]) {
    assert.match(copy, /direct global npm registry\/tarball installs on macOS and Linux/);
    assert.match(copy, /non-root users outside CI/);
    assert.match(copy, /Automatic setup is not certified for npx, local installs, source links, or Windows/);
  }
  assert.match(readme, /POSIX package path ending in \/lib\/node_modules\/underclass/);
  assert.match(readme, /project dependency installs and indirect global dependencies do not edit shell files/);
});

test('candidate onboarding describes prerequisites, shell support, opt-out, backups and undo', () => {
  for (const copy of [index, readme]) {
    assert.match(copy, /Node\.js 22\.19 or newer/);
    assert.match(copy, /Bash (?:gets )?command shortcuts/);
    assert.match(copy, /only Zsh gets the full (?:shell )?helper/);
    assert.match(copy, /non-root users outside CI/);
    assert.match(copy, /under setup --shell/);
    assert.match(copy, /managed rc blocks/);
    assert.match(copy, /backs up existing rc files/);
    assert.match(copy, /UNDER_NO_SETUP=1/);
    assert.match(copy, /under setup --undo-shell/);
    assert.match(copy, /legacy Zsh helper|legacy under danger init block/);
    assert.match(copy, /under danger uninstall-shell/);
    assert.match(copy, /[Oo]ne-time model connection is still needed/);
    assert.match(copy, /does not add an API key/);
    assert.match(copy, /or start paid inference/);
  }
});

test('danger mode permissions are distinguished from shell helper setup', () => {
  for (const copy of [index, readme]) {
    assert.match(copy, /danger mode is separate from the shell helper/i);
    assert.match(copy, /full account permissions, no sandbox, and no per-command approval/);
    assert.match(copy, /[Ee]nabling (?:the shell helper|the helper) does not enable (?:danger|that) mode/);
  }
});

test('historical and experimental evidence retains its benchmark limitations', () => {
  assert.match(current, /not a full-night run/);
  assert.match(current, /79,470 output tokens against a 60,000 soft budget/);
  assert.match(current, /No competitive SWE-bench claim/);
  assert.match(current, /all-platform install certification, or graphical-terminal clipboard certification/);
  assert.match(index, /not independently graded task success; this is not alpha\.2 validation/);
  assert.match(releases, /one historical run of our own regression suite/);
  assert.match(releases, /includes the opt-in DM-JEPA 1\.7 triage bridge/);
  assert.match(releases, /does not route normal agent requests/);
  assert.match(releases, /no dependable routing advantage/);
  assert.match(releases, /486 calls are not 486 independent tasks/);
  assert.match(readme, /does not route normal agent requests/);
  assert.doesNotMatch(readme, /absent from the frozen and installed runtime/);
});
