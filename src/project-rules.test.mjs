/**
 * discoverVerifyCommand: the machine-usable counterpart to the `no-test-command`
 * Finding — a real, runnable command `under overnight`'s requiresVerify gate can
 * execute, not just a human-readable warning.
 *
 * Run: node packages/under/src/project-rules.test.mjs   (needs a build)
 */
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist");
if (!existsSync(join(dist, "project-rules.js"))) {
  console.error("build first: npm run build");
  process.exit(2);
}
const { discoverVerifyCommand, smokeTestVerifyCommand } = await import(join(dist, "project-rules.js"));

const temps = [];
function project(pkg) {
  const dir = mkdtempSync(join(tmpdir(), "under-verify-"));
  temps.push(dir);
  if (pkg !== undefined) writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  return dir;
}

let pass = 0;
let fail = 0;
const t = async (name, fn) => {
  try {
    await fn();
    pass++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    fail++;
    console.log(`  FAIL ${name}\n       ${e.message.split("\n")[0]}`);
  }
};

await t("no package.json at all yields null", () => {
  const dir = mkdtempSync(join(tmpdir(), "under-verify-"));
  temps.push(dir);
  assert.equal(discoverVerifyCommand(dir), null);
});

await t("a real test script is preferred over anything else", () => {
  const dir = project({ scripts: { test: "vitest run", typecheck: "tsc --noEmit", build: "tsc" } });
  assert.equal(discoverVerifyCommand(dir), "npm test");
});

await t('the "no test specified" placeholder does not count as a real test script', () => {
  const dir = project({ scripts: { test: 'echo "Error: no test specified" && exit 1' } });
  assert.equal(discoverVerifyCommand(dir), null);
});

await t("with no real test script, typecheck+build+test chain in that order", () => {
  const dir = project({ scripts: { typecheck: "tsc --noEmit", build: "tsc" } });
  assert.equal(discoverVerifyCommand(dir), "npm run typecheck && npm run build");
});

await t("only a build script still yields a usable chain", () => {
  const dir = project({ scripts: { build: "tsc" } });
  assert.equal(discoverVerifyCommand(dir), "npm run build");
});

await t("no scripts at all yields null, not an empty chain", () => {
  const dir = project({ scripts: {} });
  assert.equal(discoverVerifyCommand(dir), null);
});

await t("package.json with no scripts field at all yields null", () => {
  const dir = project({ name: "x" });
  assert.equal(discoverVerifyCommand(dir), null);
});

// smokeTestVerifyCommand: proves a command RUNS, not just that discovery
// found a string. The gap this closes: an 18-track overnight workflow burned
// ~3 hours before any track's Gradle build could settle, because the verify
// command failed on a JDK/toolchain mismatch nothing about the run's own
// logic could have predicted — the discovered command was a real, sensible
// string, it just didn't work on this machine right now.

await t("a genuinely passing command reports ok, with no output captured", async () => {
  const dir = project();
  const r = await smokeTestVerifyCommand("exit 0", dir);
  assert.equal(r.ok, true);
  assert.equal(r.output, "");
});

await t("a failing command reports not-ok with the real failure text, not swallowed", async () => {
  const dir = project();
  const r = await smokeTestVerifyCommand("echo 'Type T not present' >&2 && exit 1", dir);
  assert.equal(r.ok, false);
  assert.match(r.output, /Type T not present/);
});

await t("a command that hangs past its timeout is killed and reported, not left to block forever", async () => {
  const dir = project();
  const r = await smokeTestVerifyCommand("sleep 5", dir, 200);
  assert.equal(r.ok, false);
  assert.match(r.output, /killed after/);
});

await t("runs in the given cwd, not wherever the caller happens to be", async () => {
  const dir = project();
  writeFileSync(join(dir, "marker.txt"), "here");
  const r = await smokeTestVerifyCommand("test -f marker.txt", dir);
  assert.equal(r.ok, true);
});

for (const dir of temps) rmSync(dir, { recursive: true, force: true });

console.log(`project-rules: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
