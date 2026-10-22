// Sleep-guard regression: pure decision logic (decideLidCloseAction) plus the
// full offer/apply/reset flow against injected fakes -- no real machine, no
// real sudo, no model.
//   node packages/under/src/sleep-guard.test.mjs   (needs `npm run build` first)
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { writeFileSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { decideLidCloseAction, offerLidCloseGuard } from "../dist/sleep-guard.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

process.setMaxListeners(30); // this suite calls offerLidCloseGuard() many times, each registering one 'exit' listener

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push([true, name]);
    console.log(`  ok   ${name}`);
  } catch (err) {
    results.push([false, name]);
    console.log(`  FAIL ${name}\n       ${err && err.message}`);
  }
}
function assertEq(actual, expected, msg) {
  assert.equal(actual, expected, `${msg ?? ""} (got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`);
}

// ---- decideLidCloseAction: pure branching, no I/O ----

await test("non-macOS always skips, regardless of mode or TTY", () => {
  for (const mode of ["ask", "force-on", "off"]) {
    for (const isTTY of [true, false]) {
      assertEq(decideLidCloseAction({ mode, isTTY, platform: "linux" }), "skip-platform", `mode=${mode} isTTY=${isTTY}`);
    }
  }
});

await test("mode 'off' always skips on macOS, even with a TTY", () => {
  assertEq(decideLidCloseAction({ mode: "off", isTTY: true, platform: "darwin" }), "skip-off");
  assertEq(decideLidCloseAction({ mode: "off", isTTY: false, platform: "darwin" }), "skip-off");
});

await test("mode 'force-on' applies on macOS without needing a TTY", () => {
  assertEq(decideLidCloseAction({ mode: "force-on", isTTY: false, platform: "darwin" }), "apply");
  assertEq(decideLidCloseAction({ mode: "force-on", isTTY: true, platform: "darwin" }), "apply");
});

await test("mode 'ask' without a TTY skips rather than hanging on a prompt nobody can answer", () => {
  assertEq(decideLidCloseAction({ mode: "ask", isTTY: false, platform: "darwin" }), "skip-noninteractive");
});

await test("mode 'ask' with a TTY asks", () => {
  assertEq(decideLidCloseAction({ mode: "ask", isTTY: true, platform: "darwin" }), "ask");
});

// ---- offerLidCloseGuard: full flow against injected fakes ----

await test("mode 'off' never calls runPmset or ask", async () => {
  let pmsetCalled = false, askCalled = false;
  const reset = await offerLidCloseGuard({
    mode: "off",
    isTTY: true,
    platform: "darwin",
    log: () => {},
    ask: async () => { askCalled = true; return "y"; },
    runPmset: async () => { pmsetCalled = true; return { ok: true }; },
  });
  assertEq(pmsetCalled, false, "off must never touch pmset");
  assertEq(askCalled, false, "off must never prompt");
  await reset(); // must be a safe no-op
});

await test("a 'no' answer to the prompt never applies the override", async () => {
  let pmsetCalled = false;
  await offerLidCloseGuard({
    mode: "ask",
    isTTY: true,
    platform: "darwin",
    log: () => {},
    ask: async () => "n",
    runPmset: async () => { pmsetCalled = true; return { ok: true }; },
  });
  assertEq(pmsetCalled, false, "declining must never call pmset");
});

await test("a 'y' answer applies the override, and the returned cleanup resets it exactly once", async () => {
  const calls = [];
  const reset = await offerLidCloseGuard({
    mode: "ask",
    isTTY: true,
    platform: "darwin",
    log: () => {},
    ask: async () => "y",
    runPmset: async (disable) => { calls.push(disable); return { ok: true }; },
  });
  assertEq(calls.length, 1, "applying must call pmset exactly once (disable=true)");
  assertEq(calls[0], true);
  await reset();
  assertEq(calls.length, 2, "reset must call pmset again (disable=false)");
  assertEq(calls[1], false);
  await reset(); // idempotency: a crash-path 'exit' handler firing AFTER an explicit reset must not re-run pmset
  assertEq(calls.length, 2, "reset must be idempotent -- a second call must not re-run pmset");
});

await test("force-on applies without ever calling ask", async () => {
  let askCalled = false;
  const calls = [];
  await offerLidCloseGuard({
    mode: "force-on",
    isTTY: false,
    platform: "darwin",
    log: () => {},
    ask: async () => { askCalled = true; return "y"; },
    runPmset: async (disable) => { calls.push(disable); return { ok: true }; },
  });
  assertEq(askCalled, false, "force-on must never prompt");
  assert.deepEqual(calls, [true]);
});

await test("a failed pmset call is reported and returns a safe no-op reset, not a thrown error", async () => {
  const reset = await offerLidCloseGuard({
    mode: "force-on",
    isTTY: false,
    platform: "darwin",
    log: () => {},
    ask: async () => "y",
    runPmset: async () => ({ ok: false, message: "no sudo access" }),
  });
  await reset(); // must not throw, must not call anything further
});

// ---- Signal-death backstop: SIGINT/SIGTERM must run the pmset reset ----
//
// The original bug: offerLidCloseGuard only registered a `process.on('exit')`
// handler, which Node does NOT emit on signal death. A Ctrl+C during a run
// with the lid-close override applied would leave `sudo pmset -a disablesleep 1`
// set system-wide, silently, forever. These tests prove the fix fires the
// reset on SIGINT and SIGTERM, that the process still exits with the
// conventional signal-derived code (not swallowed), and that the reset
// composes with a runner.ts-style child-group handler so both teardowns run.

/**
 * Run an inline fixture in a child Node process and signal it.
 * The fixture body must `process.send`-free; it should write the events it
 * wants the parent to observe to a temp file BEFORE awaiting a never-resolving
 * promise to park. The parent waits for that file (the "ready" sentinel),
 * then sends the signal, then reads a second file the fixture writes from
 * its signal handlers to record what happened. `console.log` is unreliable
 * on signal-killed processes; the file is written synchronously inside the
 * signal handler so it survives.
 */
async function runChildWithSignal({ fixtureBody, signal }) {
  const tmp = mkdtempSync(join(tmpdir(), "sleep-guard-test-"));
  const readyPath = join(tmp, "ready");
  const eventsPath = join(tmp, "events.json");
  const sleepGuardImport = JSON.stringify(join(__dirname, "..", "dist", "sleep-guard.js").replace(/\\\\/g, "/"));
  // The fixture is one self-contained ESM script. Args convey paths because
  // env vars would require the parent to set them, and `process.env` is
  // frozen for child processes only when explicitly configured. argv is
  // trivial and visible in --inspect debugging if a test ever fails.
  const fixture = `
import { writeFileSync } from "node:fs";
import { offerLidCloseGuard } from ${sleepGuardImport};

const readyPath = process.argv.find(a => a.startsWith("--ready=")).split("=")[1];
const eventsPath = process.argv.find(a => a.startsWith("--events=")).split("=")[1];
const events = [];
const calls = [];

function record(e) { events.push(e); writeFileSync(eventsPath, JSON.stringify({ calls, events })); }

${fixtureBody}
`;
  const fixturePath = join(tmp, "fixture.mjs");
  writeFileSync(fixturePath, fixture);
  const child = spawn(process.execPath, [fixturePath, `--ready=${readyPath}`, `--events=${eventsPath}`], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (c) => { stderr += c.toString(); });
  // Poll for the ready sentinel so we never race the fixture's setup.
  const deadline = Date.now() + 5000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      readFileSync(readyPath);
      ready = true;
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  if (!ready) {
    child.kill("SIGKILL");
    throw new Error(`child fixture never signalled ready within 5s; stderr=${stderr}`);
  }
  child.kill(signal);
  const exitInfo = await new Promise((resolve) => {
    child.on("exit", (code, sig) => resolve({ code, sig }));
  });
  let recorded = { calls: [], events: [] };
  try {
    recorded = JSON.parse(readFileSync(eventsPath, "utf8"));
  } catch {
    /* fixture never wrote from the handler — assertions will fail informatively */
  }
  rmSync(tmp, { recursive: true, force: true });
  return { exitInfo, ...recorded, stderr };
}

const pmsetBothInjections = `
  runPmset: async (disable) => {
    calls.push({ path: "async", disable });
    return { ok: true };
  },
  runPmsetSync: (disable) => {
    calls.push({ path: "sync", disable });
    // record AFTER the push so the snapshot written to eventsPath includes
    // both the async apply and this sync reset. (record runs before any
    // more microtasks; pushing first means the file reflects both calls.)
    record({ kind: "sync-reset", disable });
    return { ok: true };
  },
`;

await test("SIGINT during a guarded run runs the synchronous pmset reset and dies to SIGINT (not swallowed)", async () => {
  const { exitInfo, calls } = await runChildWithSignal({
    signal: "SIGINT",
    fixtureBody: `
await offerLidCloseGuard({
  mode: "force-on",
  isTTY: false,
  platform: "darwin",
  log: () => {},
  ask: async () => "y",
  ${pmsetBothInjections}
});
writeFileSync(process.argv.find(a => a.startsWith("--ready=")).split("=")[1], "ready");
// Park here. The parent will SIGINT us. sleep-guard's signal handler runs
// synchronously, removes itself, re-raises SIGINT. Node's default disposition
// (no listeners left after our re-raise arrives) exits with signal SIGINT.
//
// setInterval keeps the event loop non-empty so Node does NOT exit with
// code 13 on the unsettled top-level await — that would race the parent
// out of the loop before its SIGINT arrives and the test would falsely
// report no signal observed.
setInterval(() => {}, 1000);
await new Promise(() => {});
`,
  });
  assertEq(exitInfo.sig, "SIGINT", `child must die to SIGINT (got ${JSON.stringify(exitInfo)})`);
  // Async apply ran once (disable=true). The signal handler ran the sync
  // reset exactly once (disable=false). The listener removed itself before
  // the re-raise, so the default disposition (NOT a second listener call)
  // is what terminates the process — this is what proves the signal isn't
  // being swallowed and the re-raise isn't recursing.
  assert.deepEqual(calls, [
    { path: "async", disable: true },
    { path: "sync", disable: false },
  ], `unexpected pmset call sequence (got ${JSON.stringify(calls)})`);
});

await test("SIGTERM during a guarded run also runs the reset (same path as SIGINT)", async () => {
  const { exitInfo, calls } = await runChildWithSignal({
    signal: "SIGTERM",
    fixtureBody: `
await offerLidCloseGuard({
  mode: "force-on",
  isTTY: false,
  platform: "darwin",
  log: () => {},
  ask: async () => "y",
  ${pmsetBothInjections}
});
writeFileSync(process.argv.find(a => a.startsWith("--ready=")).split("=")[1], "ready");
setInterval(() => {}, 1000);
await new Promise(() => {});
`,
  });
  assertEq(exitInfo.sig, "SIGTERM", `child must die to SIGTERM (got ${JSON.stringify(exitInfo)})`);
  assert.deepEqual(calls, [
    { path: "async", disable: true },
    { path: "sync", disable: false },
  ], `unexpected pmset call sequence (got ${JSON.stringify(calls)})`);
});

await test("signal handler composes with runner.ts-style group cleanup: reset fires BEFORE the runner handler AND the process still dies to the signal", async () => {
  // Mirrors what happens in a real fan-out run: offerLidCloseGuard runs at
  // setup and registers its signal handlers, then a child is spawned and
  // runner.ts lazily registers its own in trackGroup(). Ctrl+C must:
  //   1. fire sleep-guard's sync pmset reset (registered first)
  //   2. fire runner.ts's group kill (registered second, after sleep-guard)
  //   3. both remove themselves and re-raise
  //   4. default disposition exits with signal SIGINT on the next delivery
  // The pre-fix code only had the `exit` handler, which Node never emits on
  // signal death — the reset was silently skipped and the lid-close override
  // stayed on forever.
  const { exitInfo, calls, events } = await runChildWithSignal({
    signal: "SIGINT",
    fixtureBody: `
// Sleep-guard runs at setup FIRST and registers its own SIGINT handler;
// only later (lazily, when children get spawned) does runner.ts install
// its handler via trackGroup. The order of process.on() calls below
// mirrors that real-world sequence.
await offerLidCloseGuard({
  mode: "force-on",
  isTTY: false,
  platform: "darwin",
  log: () => {},
  ask: async () => "y",
  ${pmsetBothInjections}
});
// Mimic runner.ts's trackGroup: register a SECOND SIGINT handler AFTER
// sleep-guard has installed its own. It removes itself and re-raises the
// signal — same shape as the real handler in runner.ts.
const runnerHandler = () => {
  record({ kind: "runner-handler" });
  process.removeListener("SIGINT", runnerHandler);
  process.kill(process.pid, "SIGINT");
};
process.on("SIGINT", runnerHandler);
writeFileSync(process.argv.find(a => a.startsWith("--ready=")).split("=")[1], "ready");
setInterval(() => {}, 1000);
await new Promise(() => {});
`,
  });
  assertEq(exitInfo.sig, "SIGINT", `child must die to SIGINT (got ${JSON.stringify(exitInfo)})`);
  // Reset fired exactly once on the signal — same proof as above, but with
  // a runner-style handler also in the chain.
  assert.deepEqual(calls, [
    { path: "async", disable: true },
    { path: "sync", disable: false },
  ], `pmset reset must fire on SIGINT (got ${JSON.stringify(calls)})`);
  // Critical composition assertion: sleep-guard's sync reset must run
  // BEFORE the runner-style handler. Node calls listeners in registration
  // order; sleep-guard registered during setup, runner registered after.
  // If this flips, runner would kill child groups BEFORE the pmset reset
  // runs, which is the wrong order — a child of the runner may itself be
  // a fan-out holding its own pmset overrides that need to flush first,
  // and more importantly, an exception in the runner handler would no
  // longer be the last thing the process did.
  const syncIdx = events.findIndex((e) => e.kind === "sync-reset");
  const runnerIdx = events.findIndex((e) => e.kind === "runner-handler");
  assert.ok(syncIdx !== -1, "sleep-guard sync reset must have fired");
  assert.ok(runnerIdx !== -1, "runner-style handler must have fired");
  assert.ok(syncIdx < runnerIdx, `sync reset (idx=${syncIdx}) must run before runner handler (idx=${runnerIdx}); events=${JSON.stringify(events)}`);
});

console.log(`\n${results.filter(([ok]) => ok).length}/${results.length} passed`);
process.exit(results.some(([ok]) => !ok) ? 1 : 0);
