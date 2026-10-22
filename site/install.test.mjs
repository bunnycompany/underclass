import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const installer = fileURLToPath(new URL("./install.sh", import.meta.url));
const publishedVersion = "0.1.0-alpha.1";
const candidateVersion = "0.0.1-alpha.2";

// Every executable on PATH is a fixture. The mocks cannot install packages,
// contact an endpoint, run setup, or modify the caller's home directory.
const mock = `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
const tool = basename(process.argv[1]);
const args = process.argv.slice(2);
const config = JSON.parse(readFileSync(process.env.INSTALL_FIXTURE_CONFIG, "utf8"));
appendFileSync(process.env.INSTALL_FIXTURE_LOG, JSON.stringify({ tool, args, noSetup: process.env.UNDER_NO_SETUP }) + "\\n");
function reply(value, code = 0) { console.log(value); process.exit(code); }
if (tool === "node") {
  const version = config.nodeVersion ?? "22.19.0";
  if (args[0] === "-v") reply("v" + version);
  if (args[0] === "-p" && args[1].endsWith("[0]")) reply(version.split(".")[0]);
  if (args[0] === "-p" && args[1].endsWith("[1]")) reply(version.split(".")[1]);
}
if (tool === "npm") {
  if (args.join(" ") === "-v") reply("10.9.0");
  if (args.join(" ") === "prefix -g") reply(config.prefix);
  if (args[0] === "install") process.exit(config.installExit ?? 0);
}
if (tool === "under") {
  if (args.join(" ") === "--version")
    reply("under " + (config.underVersion ?? config.version) + " (build fixture)", config.underExit ?? 0);
  if (args.join(" ") === "danger --version")
    reply("danger " + (config.dangerVersion ?? config.version), config.dangerExit ?? 0);
  if (args.join(" ") === "doctor --offline") process.exit(config.doctorExit ?? 0);
  if (args.join(" ") === "setup --shell") process.exit(config.setupExit ?? 0);
}
if (tool === "dirname" && args.length === 1) reply(dirname(args[0]));
if (tool === "rg" && args.join(" ") === "--version") reply("ripgrep fixture");
console.error("Unexpected fixture command:", tool, args);
process.exit(97);
`;

function runInstaller(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "under-install-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const prefix = join(root, "global prefix");
  mkdirSync(bin);
  mkdirSync(join(prefix, "bin"), { recursive: true });
  const mockPath = join(root, "mock.mjs");
  writeFileSync(mockPath, mock, { mode: 0o755 });
  const tools = ["node", "npm", "dirname", "danger", "brew", "sudo", "curl", "sleep"];
  if (options.rg !== false) tools.push("rg");
  for (const tool of tools) {
    if (tool !== options.missingTool) symlinkSync(mockPath, join(bin, tool));
  }
  if (options.underLocation !== "missing") {
    const underDir = options.underLocation === "prefix" ? join(prefix, "bin") : bin;
    symlinkSync(mockPath, join(underDir, "under"));
  }
  const version = options.candidate ? candidateVersion : publishedVersion;
  const tarball = join(root, "local candidate.tgz");
  if (options.candidate) writeFileSync(tarball, "fixture only; never installed");
  const configPath = join(root, "config.json");
  const logPath = join(root, "calls.jsonl");
  writeFileSync(configPath, JSON.stringify({ ...options, prefix, version }));
  writeFileSync(logPath, "");
  const env = { PATH: bin, SHELL: options.shell ?? "/bin/zsh", INSTALL_FIXTURE_CONFIG: configPath, INSTALL_FIXTURE_LOG: logPath };
  if (options.candidate) Object.assign(env, { UNDER_VERSION: version, UNDER_TARBALL: tarball });
  if (options.noSetup !== undefined) env.UNDER_NO_SETUP = options.noSetup;
  const result = spawnSync("/bin/sh", [installer], {
    cwd: root, env, encoding: "utf8", input: "", detached: true,
    timeout: 5000, killSignal: "SIGKILL", maxBuffer: 128 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  const output = result.stdout + result.stderr;
  const calls = readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  assert.ok(calls.every(({ tool }) => ["node", "npm", "under", "dirname", "rg"].includes(tool)), output);
  assert.ok(calls.filter(({ tool }) => tool === "under").every(({ args }) =>
    ["--version", "danger --version", "setup --shell", "doctor --offline"].includes(args.join(" "))), output);
  assert.ok(calls.filter(({ tool, args }) => tool === "npm" && args[0] === "install")
    .every(({ noSetup }) => noSetup === "1"), "npm's setup hook must wait for version verification");
  assert.doesNotMatch(output, /Run `under setup` now\?/);
  return { ...result, output, calls, tarball };
}

const underCalls = result => result.calls.filter(c => c.tool === "under").map(c => c.args);
const installs = result => result.calls.filter(c => c.tool === "npm" && c.args[0] === "install");
const success = result => assert.equal(result.status, 0, result.output);

test("default release verifies the sole bin and subcommand without touching danger-js", t => {
  const result = runInstaller(t);
  success(result);
  assert.deepEqual(installs(result).map(c => c.args), [[
    "install", "-g", "--no-fund", "--no-audit", `https://permanent.sh/underclass-${publishedVersion}.tgz`,
  ]]);
  assert.deepEqual(underCalls(result), [["--version"], ["danger", "--version"], ["setup", "--shell"], ["doctor", "--offline"]]);
  assert.doesNotMatch(result.output, /danger-js|collid|collision|nothing compiles/);
  assert.match(result.output, /dependencies may compile native components/);
  assert.match(result.output, /Open a new terminal, then type `_` or `danger`/);
  assert.match(result.output, /One-time model connection is still needed: run `under setup`/);
  assert.doesNotMatch(result.output, /under danger init/);
});

test("unpublished candidate overrides version and local tarball, preserving spaces", t => {
  const result = runInstaller(t, { candidate: true, nodeVersion: "24.0.0", shell: "/bin/bash" });
  success(result);
  assert.deepEqual(installs(result).map(c => c.args), [["install", "-g", "--no-fund", "--no-audit", result.tarball]]);
  assert.match(result.output, /under 0\.0\.1-alpha\.2 — installer/);
  assert.match(result.output, /Open a new terminal, then type `_` or `danger`/);
  assert.deepEqual(underCalls(result), [["--version"], ["danger", "--version"], ["setup", "--shell"], ["doctor", "--offline"]]);
  assert.doesNotMatch(result.output, /underclass@|permanent\.sh\/underclass-|0\.1\.0-alpha\.1/);
});

test("missing system rg explains bundled and portable fallbacks without installing tools", t => {
  const result = runInstaller(t, { rg: false });
  success(result);
  assert.match(result.output, /bundled ripgrep, then grep\/find if unavailable/);
  assert.doesNotMatch(result.output, /fastest search tool needs it|brew install ripgrep|Install it now/);
});

test("verification resolves the installed under from npm's prefix when absent on PATH", t => {
  const result = runInstaller(t, { underLocation: "prefix", candidate: true });
  success(result);
  assert.deepEqual(underCalls(result), [["--version"], ["danger", "--version"], ["setup", "--shell"], ["doctor", "--offline"]]);
});

test("an unresolved under is explicitly unverified and gives both manual version checks", t => {
  const result = runInstaller(t, { underLocation: "missing" });
  success(result);
  assert.match(result.output, /Installed, NOT yet verified/);
  assert.match(result.output, /under --version/);
  assert.match(result.output, /under danger --version/);
  assert.match(result.output, /under setup --shell/);
  assert.deepEqual(underCalls(result), []);
});

test("failed npm install stops before version checks or doctor", t => {
  const result = runInstaller(t, { installExit: 1 });
  assert.equal(result.status, 1, result.output);
  assert.equal(installs(result).length, 1);
  assert.deepEqual(underCalls(result), []);
  assert.match(result.output, /Do NOT reach for sudo/);
  assert.match(result.output, /npm config set prefix ~\/.npm-global/);
  assert.match(result.output, /export PATH=~\/.npm-global\/bin:\$PATH/);
});

for (const options of [{ nodeVersion: "21.9.0" }, { nodeVersion: "22.18.0" }, { missingTool: "node" }, { missingTool: "npm" }]) {
  test(`prerequisite failure prevents installation: ${JSON.stringify(options)}`, t => {
    const result = runInstaller(t, options);
    assert.equal(result.status, 1, result.output);
    assert.deepEqual(installs(result), []);
    assert.deepEqual(underCalls(result), []);
    if (options.missingTool === "npm") {
      assert.match(result.output, /normally ships with Node/);
    } else {
      assert.match(result.output, />= 22\.19/);
      assert.match(result.output, /brew (?:install|upgrade) node/);
      assert.match(result.output, /nodejs\.org|nvm install 22/);
    }
  });
}

for (const options of [{ underVersion: "0.0.1-alpha.20" }, { dangerVersion: "0.0.1-alpha.20" }, { underExit: 1 }, { dangerExit: 1 }]) {
  test(`version mismatch or failing command cannot pass verification: ${JSON.stringify(options)}`, t => {
    const result = runInstaller(t, { candidate: true, ...options });
    assert.equal(result.status, 1, result.output);
    assert.ok(!underCalls(result).some(args => ["doctor", "setup"].includes(args[0])));
    assert.doesNotMatch(result.output, /Open a new terminal/);
  });
}

test("offline doctor failure is advisory and never starts interactive setup", t => {
  const result = runInstaller(t, { doctorExit: 1 });
  success(result);
  assert.match(result.output, /doctor flagged the items above/);
  assert.match(result.output, /Open a new terminal, then type `_` or `danger`/);
});

test("shell setup failure is advisory and gives a retry without claiming helpers are ready", t => {
  const result = runInstaller(t, { setupExit: 1 });
  success(result);
  assert.deepEqual(underCalls(result), [["--version"], ["danger", "--version"], ["setup", "--shell"], ["doctor", "--offline"]]);
  assert.match(result.output, /shell setup did not finish\. Retry: under setup --shell/);
  assert.match(result.output, /One-time model connection is still needed/);
  assert.doesNotMatch(result.output, /Open a new terminal/);
});

test("UNDER_NO_SETUP=1 skips automatic setup while preserving verification and offline doctor", t => {
  const result = runInstaller(t, { noSetup: "1" });
  success(result);
  assert.deepEqual(underCalls(result), [["--version"], ["danger", "--version"], ["doctor", "--offline"]]);
  assert.match(result.output, /Shell setup skipped \(UNDER_NO_SETUP=1\)/);
  assert.match(result.output, /Enable it later with: under setup --shell/);
  assert.doesNotMatch(result.output, /Open a new terminal/);
});

test("UNDER_NO_SETUP=0 allows shell setup after npm's hook was suppressed", t => {
  const result = runInstaller(t, { noSetup: "0" });
  success(result);
  const setup = result.calls.filter(c => c.tool === "under" && c.args[0] === "setup");
  assert.equal(setup.length, 1);
  assert.deepEqual(setup[0].args, ["setup", "--shell"]);
  assert.equal(setup[0].noSetup, "0");
  assert.match(result.output, /Open a new terminal/);
});

for (const shell of ["/usr/bin/fish", ""]) {
  test(`unsupported or unknown shell does not promise helpers are ready: ${JSON.stringify(shell)}`, t => {
    const result = runInstaller(t, { shell });
    success(result);
    assert.deepEqual(underCalls(result), [["--version"], ["danger", "--version"], ["setup", "--shell"], ["doctor", "--offline"]]);
    assert.match(result.output, /Shell helpers support Bash\/Zsh/);
    assert.match(result.output, /One-time model connection is still needed/);
    assert.doesNotMatch(result.output, /Open a new terminal/);
  });
}
