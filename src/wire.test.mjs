/**
 * Wire-level tests: what `under` actually sends, and what its exit code says.
 *
 * These exist because unit tests over the context arithmetic all passed while
 * the shipped default was putting `max_completion_tokens: 151` on the wire —
 * no unit test knows what the tool schemas cost, and no exit-code test knows
 * whether the endpoint reported usage. Only a captured request and a real
 * child process know. Both A5 and A1 shipped through that gap.
 *
 *   A5  the pre-flight guard used a static prompt floor blind to ~2,950 tokens
 *       of tool schemas + system prompt, so an 8192 window passed the guard and
 *       starved generation to nothing.
 *   A1  detectSilentNoOp read `input < 500 -> skip` from summed usage, so an
 *       endpoint that OMITS usage produced zeros and disarmed the guard — a
 *       run that did nothing exited 0.
 *
 * They land together because A5 manufactures the exact turn shape A1 fails to
 * see (collapsed budget, no tool calls) — the same masking relationship D1/D2
 * had, and the same rule: fixing one alone re-arms the other.
 *
 * Run: node packages/under/src/wire.test.mjs   (needs a build; no model, no
 * network beyond 127.0.0.1)
 */
import { strict as assert } from "node:assert";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startStubEndpoint } from "./test-support/stub-endpoint.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist", "index.js");
if (!existsSync(dist)) {
  console.error("build first: npm run build");
  process.exit(2);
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
    console.log(`  FAIL ${name}\n       ${String(e.message).split("\n")[0]}`);
  }
};

await t('workflow CLI accepts fallback flags without making inference requests', async () => {
  const run = (args) => new Promise((resolve) => execFile(process.execPath,
    [dist, 'workflow', 'overnight', '--dry-run', ...args], { timeout: 15000 },
    (error, stdout, stderr) => resolve({ error, stdout, stderr })));
  const valid = await run(['--fallback-model', 'custom/fallback', '--transient-retries', '0']);
  assert.equal(valid.error, null, valid.stderr);
  assert.match(valid.stdout, /overnight/);
  const invalid = await run(['--transient-retries', '-1']);
  assert.ok(invalid.error);
  assert.match(invalid.stderr, /non-negative integer/);
});

await t('real PTY CLI accepts a follow-up while the first response is streaming', async () => {
  const home = mkdtempSync(join(tmpdir(), 'under-wire-live-'));
  const stub = await startStubEndpoint({ contextLength: 131072, replyForRequest: (_body, n) => n === 1
    ? { content: 'First response is streaming.\n\n', delayMs: 1500 }
    : { content: 'Second response completed.\n' } });
  const program = `
import os, pty, select, subprocess, sys, time, fcntl, termios, struct
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))
child = subprocess.Popen([sys.argv[1], sys.argv[2], '--base-url', sys.argv[3], '-m', 'custom/stub-model'],
    stdin=slave, stdout=slave, stderr=slave, cwd=sys.argv[4], start_new_session=True,
    env={**os.environ, 'HOME': sys.argv[4], 'TERM': 'xterm-256color', 'UNDER_NO_ACTIVITY': '',
      'UNDER_ALLOW_NO_TOOLS': '1', 'UNDER_NO_TELEMETRY': '1', 'UNDER_NO_EGRESS_NOTICE': '1',
      'UNDERCLASS_LMSTUDIO_BASE': 'http://127.0.0.1:1/v1', 'UNDERCLASS_OLLAMA_BASE': 'http://127.0.0.1:1/v1'})
os.close(slave)
seen = b''
def until(needle):
    global seen
    deadline = time.monotonic() + 8
    while needle not in seen and time.monotonic() < deadline:
        if select.select([master], [], [], .02)[0]:
            try: seen += os.read(master, 65536)
            except OSError: break
    assert needle in seen, ('missing', needle, seen[-1000:])
try:
    until(b'Enter sends/queues')
    os.write(master, b'explain the first task\\r')
    until(b'First response is streaming.')
    os.write(master, b'explain the follow-up\\r')
    until(b'follow-up queued after the current task')
    until(b'Second response completed.')
    os.write(master, b'/swarm\\r')
    until(b'Swarm: model-directed')
    os.write(master, b'/quit\\r')
    deadline = time.monotonic() + 5
    while child.poll() is None and time.monotonic() < deadline:
        if select.select([master], [], [], .02)[0]:
            try: seen += os.read(master, 65536)
            except OSError: break
    assert child.wait(timeout=1) in [0, 130]
finally:
    if child.poll() is None: child.kill(); child.wait()
    os.close(master)
print('live follow-up and swarm status passed')
`;
  try {
    const result = await new Promise((resolve, reject) => execFile('python3', ['-c', program, process.execPath, dist, stub.baseUrl, home],
      { encoding: 'utf8', timeout: 20000 }, (error, stdout, stderr) => error ? reject(new Error((stderr || error.message).replace(/\n/g, ' '))) : resolve(stdout)));
    assert.match(result, /live follow-up and swarm status passed/);
    assert.equal(stub.state.requests.length, 2);
    assert.ok(stub.state.requests[1].messages.some((message) => message.role === 'user' && JSON.stringify(message.content).includes('explain the follow-up')));
  } finally { await stub.close(); rmSync(home, { recursive: true, force: true }); }
});

/**
 * Run `under` as a real child against a stub, hermetically:
 * HOME is a temp dir (no model map, no telemetry pollution — telemetry is
 * disabled outright) and the LM Studio/Ollama discovery bases point at a dead
 * port so the run cannot see any real server on this machine.
 *
 * ASYNC on purpose. The stub server lives in THIS process, and execFileSync
 * blocks the event loop — so the stub could never answer the child, every
 * probe timed out, and all four tests failed with "cannot reach" against a
 * perfectly healthy stub. The test deadlocked itself and blamed the code.
 */
function runUnder(stub, prompt, env = {}, tools, fixture) {
  const home = mkdtempSync(join(tmpdir(), "under-wire-home-"));
  if (fixture) for (const [name, contents] of Object.entries(fixture)) writeFileSync(join(home, name), contents);
  return new Promise((resolve) => {
    const args = [dist, "--base-url", stub.baseUrl, "-m", "custom/stub-model"];
    if (tools) args.push("--tools", tools);
    args.push("--", prompt);
    execFile(
      "node",
      args,
      {
        encoding: "utf8",
        timeout: 60_000,
        cwd: fixture ? home : undefined,
        env: {
          ...process.env,
          HOME: home,
          UNDER_NO_TELEMETRY: "1",
          UNDERCLASS_LMSTUDIO_BASE: "http://127.0.0.1:1/v1",
          UNDERCLASS_OLLAMA_BASE: "http://127.0.0.1:1/v1",
          UNDER_NO_EGRESS_NOTICE: "1",
          ...env,
        },
      },
      (err, out, errOut) => {
        rmSync(home, { recursive: true, force: true });
        resolve({ code: err ? (err.code ?? -1) : 0, out: out ?? "", err: errOut ?? "" });
      },
    );
  });
}

await t('piped workflow answers retain JSON strings and Markdown byte-for-byte', async () => {
  const value = { steps: [{ prompt: 'Keep `parse_fields`, **bounds**, \\n and "quotes". '.repeat(120), files: ['a_b.py'] }] };
  const replyText = JSON.stringify(value, null, 2);
  const stub = await startStubEndpoint({ contextLength: 131072, replyText });
  try {
    const result = await runUnder(stub, 'Return the requested plan.', { UNDER_ALLOW_NO_TOOLS: '1', UNDER_WORKFLOW_DEPTH: '1' }, 'read');
    assert.equal(result.code, 0, result.err);
    assert.equal(result.out, replyText + '\n');
    assert.deepEqual(JSON.parse(result.out), value);
    assert.equal(stub.state.requests.length, 1, 'a valid reply must not cause a retry');
  } finally { await stub.close(); }
});

// ---- A5: the declared window is weighed against the REAL first request ----

await t("A5: an 8192 window with the full toolset is refused BEFORE any request", async () => {
  const stub = await startStubEndpoint({ contextLength: 8192 });
  try {
    const r = await runUnder(stub, "fix the bug in a.js");
    assert.equal(r.code, 1, `expected exit 1, got ${r.code}\nstderr: ${r.err.slice(0, 400)}`);
    assert.match(r.err, /context window/, "the refusal must name the window");
    assert.equal(
      stub.state.requests.length,
      0,
      "the refusal must happen before the first completion request — a request that was sent is money spent",
    );
  } finally {
    await stub.close();
  }
});

await t("explicit repair profiles get an action-first prompt without unavailable fan-out", async () => {
  const stub = await startStubEndpoint({ contextLength: 131072, replyText: "I would inspect the files." });
  try {
    await runUnder(stub, "fix the bug in a.js", { UNDER_ALLOW_NO_TOOLS: "1" }, "read,bash,edit");
    const request = stub.state.requests[0];
    const messages = JSON.stringify(request?.messages ?? []);
    assert.match(messages, /Repository repair/, "repair profile did not receive its execution directive");
    assert.match(messages, /concrete read or targeted search/, "first tool action was not encouraged");
    assert.match(messages, /write\/mutation path that creates invalid state/, "repair prompt can mask an invariant violation at its reader");
    assert.match(messages, /set -o pipefail/, "piped test failures could be hidden by a successful formatter");
    assert.match(messages, /Do not create scratch scripts/, "repair prompt permits untracked verification scripts");
    assert.match(messages, /every\s+mode named in the report/, "verification prompt can skip affected behavior modes");
    assert.match(messages, /actual result says it passed/, "verification prompt permits inferred test success");
    assert.match(messages, /source before rerunning/i, "verification prompt may repeat a known failing command instead of repairing it");
    assert.match(messages, /do not repeat the unchanged failing command/i, "verification prompt permits wasting the bounded repair budget");
    assert.match(messages, /do not pipe pytest through tail/i, "verification prompt can truncate the diagnostic failure summary");
    assert.match(messages, /do not write inline reproductions/i, "verification prompt can spend the repair budget guessing private test APIs");
    assert.doesNotMatch(messages, /delegate one small/i, "prompt recommends unavailable fan-out");
    assert.doesNotMatch(messages, /## Non-interactive run/, "generic directive was stacked on top of the focused profile");
    assert.deepEqual((request?.tools ?? []).map((tool) => tool.function.name).sort(), ["bash", "edit", "read"]);
  } finally {
    await stub.close();
  }
});

await t("A5 control: a real window proceeds, and the wire carries a usable budget", async () => {
  const stub = await startStubEndpoint({ contextLength: 131072, replyText: "All done — nothing needed changing." });
  try {
    const r = await runUnder(stub, "say hi", { UNDER_ALLOW_NO_TOOLS: "1" });
    assert.equal(r.code, 0, `expected exit 0, got ${r.code}\nstderr: ${r.err.slice(0, 400)}`);
    assert.ok(stub.state.requests.length >= 1, "the run must actually reach the endpoint");
    const req = stub.state.requests[0];
    // pi sends the clamped value as one of these, per API dialect. Whichever it
    // is, it must be a USABLE budget — this line is the entire point of the
    // file: the same assertion against the unfixed build reads 151.
    const budget = req.max_completion_tokens ?? req.max_tokens;
    assert.ok(
      typeof budget === "number" && budget >= 512,
      `first request carries max tokens ${budget} — below the usable floor`,
    );
  } finally {
    await stub.close();
  }
});

// ---- A1: absent usage must not disarm the silent-no-op detector ----

await t("A1: no usage + empty reply + no tools exits 1, not 0", async () => {
  const stub = await startStubEndpoint({ contextLength: 131072, replyText: "", includeUsage: false });
  try {
    const r = await runUnder(stub, "fix the bug in a.js");
    assert.equal(r.code, 1, `a run that did nothing must not exit ${r.code}`);
    assert.match(r.err, /no token usage/, "the diagnosis must say usage was absent");
  } finally {
    await stub.close();
  }
});

await t("A1: no usage + a real prose answer honors the reasoning-only waiver", async () => {
  const stub = await startStubEndpoint({
    contextLength: 131072,
    includeUsage: false,
    replyText: "The config merge drops nested keys because Object.assign is shallow; use a deep merge.",
  });
  try {
    const r = await runUnder(stub, "why does the config merge drop nested keys?", { UNDER_ALLOW_NO_TOOLS: "1" });
    assert.equal(r.code, 0, `a waived reasoning-only run must exit 0, got ${r.code}\nstderr: ${r.err.slice(0, 400)}`);
  } finally {
    await stub.close();
  }
});

await t("A1: a one-character prompt that greets is not a silent no-op", async () => {
  // `_ _` / `under --continue -- _`: resume (or a fresh tool-enabled turn)
  // reports ~5k input tokens from schemas+history. The model correctly calls
  // no tools and says hello. That used to exit 1 as "described the work".
  const stub = await startStubEndpoint({
    contextLength: 131072,
    includeUsage: true,
    usage: { prompt_tokens: 5001, completion_tokens: 38 },
    replyText: "Hello! How can I help you today?",
  });
  try {
    const r = await runUnder(stub, "_");
    assert.equal(r.code, 0, `expected exit 0, got ${r.code}\nstderr: ${r.err.slice(0, 400)}`);
    assert.equal(/described the work|called no tools/.test(r.err), false, `must not diagnose a greeting as a no-op:\n${r.err.slice(0, 400)}`);
  } finally {
    await stub.close();
  }
});

await t("A1: no usage + prose WITHOUT the waiver is still called out as no work done", async () => {
  const stub = await startStubEndpoint({
    contextLength: 131072,
    includeUsage: false,
    replyText: "I would edit a.js line 3 to fix this. The change is straightforward.",
  });
  try {
    const r = await runUnder(stub, "fix the bug in a.js");
    assert.equal(r.code, 1, "described-not-done must fail the run even when usage is absent");
    assert.match(r.err, /called no tools/, "the diagnosis must say no tools ran");
  } finally {
    await stub.close();
  }
});

await t("cached input is included in total input and identified separately", async () => {
  const stub = await startStubEndpoint({
    contextLength: 131072,
    replyText: "A shallow merge replaces nested objects.",
    usage: { prompt_tokens: 4000, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 3000 } },
  });
  try {
    const r = await runUnder(stub, "explain shallow merges", { UNDER_ALLOW_NO_TOOLS: "1" });
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /4000 in \/ 40 out tokens/);
    assert.match(r.err, /3000 cached reads/);
  } finally {
    await stub.close();
  }
});

for (const mode of ['edit-only', 'prefix-continuation']) await t(`repair handoff wire: ${mode}`, async () => {
  const stub = await startStubEndpoint({
    contextLength: 131072,
    replyForRequest: (_body, n) => n === 1 ? { toolCalls: [{ id: 'read-one', type: 'function',
      function: { name: 'read', arguments: JSON.stringify({ path: join(here, '..', 'package.json') }) } }] }
      : { content: 'The evidence has been reviewed.' },
  });
  try {
    const r = await runUnder(stub, 'Inspect the source and repair the bug.', {
      UNDER_SWE_CONTINUE_ON_LENGTH: '1', UNDER_SWE_MAX_INVESTIGATION_CALLS: '1',
      UNDER_SWE_MAX_RECOVERY_CALLS: '2', UNDER_SWE_RECOVERY_MODE: mode,
    });
    assert.equal(stub.state.requests.length, 2, r.err);
    const [first, second] = stub.state.requests;
    if (mode === 'prefix-continuation') {
      assert.deepEqual(second.tools, first.tools, 'schemas must remain byte-equivalent');
      assert.deepEqual(second.messages.slice(0, first.messages.length), first.messages, 'the existing request prefix must remain unchanged');
      assert.ok(second.messages.some((m) => m.role === 'tool'), 'verified tool evidence must remain in context');
      assert.match(r.err, /experimental prefix-continuation repair/);
      assert.doesNotMatch(r.err, /compacting conversation/);
    } else {
      assert.notDeepEqual(second.tools, first.tools, 'the default still narrows to edit tools');
      assert.equal(second.tools.some((tool) => tool.function.name === 'read'), false);
    }
  } finally { await stub.close(); }
});

await t('prefix-continuation repair retains its tool-call bound', async () => {
  const stub = await startStubEndpoint({ contextLength: 131072,
    replyForRequest: (_body, n) => ({ toolCalls: [{ id: `read-${n}`, type: 'function',
      function: { name: 'read', arguments: JSON.stringify({ path: join(here, '..', 'package.json') }) } }] }),
  });
  try {
    const r = await runUnder(stub, 'Inspect and repair the source.', {
      UNDER_SWE_CONTINUE_ON_LENGTH: '1', UNDER_SWE_MAX_INVESTIGATION_CALLS: '1',
      UNDER_SWE_MAX_RECOVERY_CALLS: '2', UNDER_SWE_RECOVERY_MODE: 'prefix-continuation',
    });
    assert.equal(r.code, 1, 'an interrupted repair must not claim success');
    assert.equal(stub.state.requests.length, 3, r.err);
    assert.match(r.err, /recovery completed 2 tool calls \(target 2\); stopping after the repair batch/);
  } finally { await stub.close(); }
});

for (const phase of ['investigation', 'repair']) await t(`SIGINT during ${phase} never starts another repair prompt`, async () => {
  const home = mkdtempSync(join(tmpdir(), 'under-wire-cancel-'));
  const marker = join(home, 'cancel-ready');
  let child;
  const stub = await startStubEndpoint({ contextLength: 131072,
    replyForRequest: (_body, n) => ({ toolCalls: [{ id: `call-${n}`, type: 'function', function:
      phase === 'repair' && n === 1
        ? { name: 'read', arguments: JSON.stringify({ path: join(here, '..', 'package.json') }) }
        : { name: 'bash', arguments: JSON.stringify({ command: 'touch cancel-ready; sleep 20', timeout: 25 }) },
    }] }),
  });
  try {
    const result = await new Promise((resolve, reject) => {
      child = spawn(process.execPath, [dist, '--base-url', stub.baseUrl, '-m', 'custom/stub-model', '--', 'Inspect and repair the bug.'], {
        cwd: home, stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, HOME: home, UNDER_NO_TELEMETRY: '1', UNDER_NO_EGRESS_NOTICE: '1',
          UNDERCLASS_LMSTUDIO_BASE: 'http://127.0.0.1:1/v1', UNDERCLASS_OLLAMA_BASE: 'http://127.0.0.1:1/v1',
          UNDER_SWE_CONTINUE_ON_LENGTH: '1', UNDER_SWE_MAX_INVESTIGATION_CALLS: '1',
          UNDER_SWE_RECOVERY_MODE: 'prefix-continuation', UNDER_SWE_MAX_RECOVERY_CALLS: '1' },
      });
      let stderr = '', cancelled = false;
      child.stderr.on('data', (bytes) => { stderr += bytes.toString(); });
      const poll = setInterval(() => {
        if (!cancelled && existsSync(marker)) { cancelled = true; child.kill('SIGINT'); }
      }, 10);
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('cancellation fixture did not settle')); }, 15_000);
      const cleanup = () => { clearInterval(poll); clearTimeout(timer); };
      child.on('error', (error) => { cleanup(); reject(error); });
      child.on('close', (code, signal) => { cleanup(); resolve({ code, signal, stderr, cancelled }); });
    });
    assert.equal(result.cancelled, true, result.stderr);
    assert.equal(result.code, 1, result.stderr);
    assert.equal(stub.state.requests.length, phase === 'repair' ? 2 : 1, result.stderr);
    assert.doesNotMatch(result.stderr, /source edit made; running|final edit continuation/);
    if (phase === 'investigation') assert.doesNotMatch(result.stderr, /starting the bounded|handing off/);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = new Promise((resolve) => child.once('close', resolve));
      child.kill('SIGKILL'); await closed;
    }
    await stub.close();
    rmSync(home, { recursive: true, force: true });
  }
});

for (const [owner, effort, expected, gate = '1'] of [['splash', 'none', 'none'], ['splash', 'default', undefined], ['other', 'none', undefined], ['splash', 'none', undefined, '0']]) {
  await t(`reasoning wire: owner=${owner}, effort=${effort}, gate=${gate}`, async () => {
    const stub = await startStubEndpoint({ owner, contextLength: 131072, replyText: 'Hello, how can I help?' });
    try {
      const r = await runUnder(stub, '_', { UNDER_SWE_CONTINUE_ON_LENGTH: gate, UNDER_SWE_REASONING_EFFORT: effort, UNDER_STREAM_DIAGNOSTICS: '0' });
      assert.equal(r.code, 0, r.err);
      assert.equal(stub.state.requests.length, 1);
      assert.equal(stub.state.requests[0].reasoning_effort, expected);
      const summaries = r.err.split('\n').filter((line) => line.startsWith('under: stream-health '));
      if (owner === 'splash' && gate === '1') {
        const reports = summaries.map((line) => JSON.parse(line.slice('under: stream-health '.length)));
        const checkpoints = reports.filter((health) => health.end === 'checkpoint');
        assert.ok(checkpoints.length > 0 && checkpoints.length <= 16);
        const finals = reports.filter((health) => health.end !== 'checkpoint');
        assert.equal(finals.length, 1);
        const health = finals[0];
        assert.equal(health.doneSeen, true);
        assert.equal(health.finishSeen, true);
        assert.equal(health.contentCharacters, 'Hello, how can I help?'.length);
        assert.doesNotMatch(summaries.join('\n'), /Hello|Bearer|stub-model|127\.0\.0\.1/);
      } else assert.equal(summaries.length, 0, 'ordinary sessions and unrelated providers are untouched');
    } finally { await stub.close(); }
  });
}

await t('stream checkpoints survive SIGKILL of the real CLI during an incomplete response', async () => {
  const stub = await startStubEndpoint({ owner: 'splash', contextLength: 131072,
    replyForRequest: () => ({ content: 'private fixture text', stall: true }) });
  const home = mkdtempSync(join(tmpdir(), 'under-wire-kill-'));
  let child;
  try {
    const result = await new Promise((resolve, reject) => {
      child = spawn(process.execPath, [dist, '--base-url', stub.baseUrl, '-m', 'custom/stub-model', '--', 'answer'], {
        stdio: ['ignore', 'ignore', 'pipe'], cwd: home,
        env: { ...process.env, HOME: home, UNDER_NO_TELEMETRY: '1', UNDER_NO_EGRESS_NOTICE: '1',
          UNDERCLASS_LMSTUDIO_BASE: 'http://127.0.0.1:1/v1', UNDERCLASS_OLLAMA_BASE: 'http://127.0.0.1:1/v1',
          UNDER_SWE_CONTINUE_ON_LENGTH: '1', UNDER_STREAM_DIAGNOSTICS: '1' },
      });
      let stderr = '', killed = false;
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('no partial checkpoint within 15s')); }, 15_000);
      child.stderr.on('data', (bytes) => {
        stderr += bytes.toString();
        for (const line of stderr.split('\n').slice(0, -1)) {
          if (!line.startsWith('under: stream-health ')) continue;
          const health = JSON.parse(line.slice('under: stream-health '.length));
          if (!killed && health.end === 'checkpoint' && health.contentCharacters > 0) {
            killed = true; child.kill('SIGKILL');
          }
        }
      });
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
      child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stderr }); });
    });
    assert.equal(result.signal, 'SIGKILL');
    const summaries = result.stderr.split('\n').filter((line) => line.startsWith('under: stream-health '));
    const reports = summaries.map((line) => JSON.parse(line.slice('under: stream-health '.length)));
    assert.ok(reports.length > 0 && reports.length <= 16);
    assert.ok(reports.every((h) => h.end === 'checkpoint' && !h.finishSeen && !h.doneSeen));
    assert.ok(reports.some((h) => h.contentCharacters === 'private fixture text'.length));
    assert.doesNotMatch(summaries.join('\n'), /private|fixture|Bearer|stub-model|127\.0\.0\.1/);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = new Promise((resolve) => child.once('close', resolve));
      child.kill('SIGKILL'); await closed;
    }
    await stub.close();
    rmSync(home, { recursive: true, force: true });
  }
});

await t('definition preview reaches the real SDK prompt without an extra read or factory docs', async () => {
  const prose = Array(100).fill('    Unneeded long factory documentation.').join('\n');
  const stub = await startStubEndpoint({ contextLength: 131072,
    replyForRequest: (_body, n) => n === 1 ? { toolCalls: [{ id: 'definition', type: 'function',
      function: { name: 'repo_search', arguments: JSON.stringify({ query: 'Widget', type: 'definition', glob: '*.py' }) } }] }
      : { content: 'The factory delegates to WidgetImplementation.' },
  });
  try {
    const fixture = { 'factory.py': `def Widget(name):\n    """Factory docs.\n${prose}\n    """\n    return make(name, WidgetImplementation)\n` };
    const r = await runUnder(stub, 'Find the Widget implementation.', {}, 'repo_search,read', fixture);
    assert.equal(r.code, 0, r.err);
    assert.equal(stub.state.requests.length, 2);
    const result = stub.state.requests[1].messages.find((message) => message.role === 'tool');
    assert.ok(result, 'real SDK must carry the repository search result');
    assert.match(result.content, /factory\.py:1/);
    assert.match(result.content, /104:.*return make\(name, WidgetImplementation\)/);
    assert.match(result.content, /leading docstring omitted/);
    assert.doesNotMatch(result.content, /Unneeded long factory documentation/);
    assert.equal(stub.state.requests[0].tools.find((tool) => tool.function.name === 'repo_search').function.description.includes('not complete bodies'), true);
  } finally { await stub.close(); }
});

for (const canRun of ['0', '1']) await t(`post-edit verification matches test capability ${canRun}`, async () => {
  const stub = await startStubEndpoint({ contextLength: 131072,
    replyForRequest: (_body, n) => n === 1 ? { toolCalls: [{ id: 'read-source', type: 'function',
      function: { name: 'read', arguments: JSON.stringify({ path: 'sample.py' }) } }] }
      : n === 2 ? { toolCalls: [{ id: 'edit-source', type: 'function', function: { name: 'edit',
        arguments: JSON.stringify({ path: 'sample.py', oldText: 'x = 1', newText: 'x = 2' }) } }] }
      : { content: 'The source edit is present; behavior remains unverified.' },
  });
  try {
    const r = await runUnder(stub, 'Fix sample.py.', {
      UNDER_SWE_CONTINUE_ON_LENGTH: '1', UNDER_SWE_MAX_INVESTIGATION_CALLS: '1',
      UNDER_SWE_MAX_RECOVERY_CALLS: '2', UNDER_SWE_RECOVERY_MODE: 'prefix-continuation', UNDER_SWE_CAN_RUN_TESTS: canRun,
    }, 'read,edit,bash', { 'sample.py': 'x = 1\n' });
    assert.equal(stub.state.requests.length, 4, r.err);
    const last = JSON.stringify(stub.state.requests[3].messages.at(-1));
    if (canRun === '0') {
      assert.match(last, /no installed language environment/);
      assert.match(last, /tests were not run/);
      assert.doesNotMatch(last, /Run pytest directly/);
    } else {
      assert.match(last, /Run pytest directly/);
      assert.match(last, /Only claim success when the tool result/);
    }
  } finally { await stub.close(); }
});

console.log(`wire: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
