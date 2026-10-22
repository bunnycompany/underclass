// Real temporary git repos and deterministic runners; no model or live state.
// UNDER_DIST=.underclass/retry-fix/dist node --test packages/under/src/workflow-retry-safety.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const distUrl = process.env.UNDER_DIST
  ? pathToFileURL(`${resolve(process.env.UNDER_DIST)}/`)
  : new URL("../dist/", import.meta.url);
const { runOneAgent, READ_ONLY_TOOLS } = await import(new URL("workflow/agent.js", distUrl));
const schema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
const valid = '{"ok":true}';
const prompt = "Append one row to ledger.txt and commit the change.";
const unavailable = [
  "404: No endpoints found for primary/retired",
  "model primary/retired not found",
  "model primary/retired does not exist",
  "model primary/retired not available",
  "invalid model: primary/retired",
];

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "under-retry-safety-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Retry Test");
  git(repo, "config", "user.email", "retry-test@example.invalid");
  // Do not inherit a user's hooks or signing setup in disposable test repos.
  git(repo, "config", "core.hooksPath", join(dir, "no-hooks"));
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "ledger.txt"), "base\n");
  writeFileSync(join(repo, ".gitignore"), "ignored.txt\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "seed");
  const base = git(repo, "rev-parse", "HEAD");
  const path = join(dir, "pinned");
  git(repo, "worktree", "add", "-b", "task", path);
  return { dir, repo, base, path, pinned: { worktree: { path, branch: "task" } } };
}

async function run(f, reply, opts = {}, config = {}) {
  const calls = [];
  const logs = [];
  const ctx = {
    root: f.repo,
    runId: "retry-safety",
    worktreeDir: join(f.dir, "allocated"),
    defaultModel: "primary/model",
    transientRetries: 1,
    transientBackoffMs: 0,
    fallbackModels: ["backup/model", "last/model"],
    usage: () => ({ tokensIn: 7, tokensOut: 3 }),
    log: (message) => logs.push(message),
    ...config,
    runner: {
      async run(task) {
        // The runtime appends model overrides in place; preserve each attempt.
        calls.push({ ...task, args: [...task.args], env: { ...task.env } });
        const text = await reply(task, calls.length);
        return { text, stderr: "", truncated: false };
      },
    },
  };
  const out = await runOneAgent(ctx, 1, prompt, opts);
  return { ...out, calls, logs };
}

function append(cwd, commit = true) {
  appendFileSync(join(cwd, "ledger.txt"), "effect\n");
  if (commit) {
    git(cwd, "add", "ledger.txt");
    git(cwd, "commit", "-m", "one effect");
  }
}

function assertRecovery(out, reason) {
  assert.equal(out.value, null);
  assert.equal(out.record.status, "failed");
  assert.equal(out.record.recoveryNeeded, true);
  assert.match(out.record.error, /recovery needed.*automatic replay suppressed/);
  assert.match(out.record.error, reason);
  assert.equal(out.calls.length, 1, "must never restart a possibly completed task");
  assert.equal(out.record.retries, undefined);
  assert.equal(out.record.fallbackModel, undefined);
  assert.deepEqual([out.record.tokensIn, out.record.tokensOut], [7, 3]);
  assert(!out.logs.some((line) => /retry \d|switching to fallback/.test(line)));
}

function assertOneCommit(f, cwd) {
  assert.equal(git(cwd, "rev-list", "--count", `${f.base}..HEAD`), "1");
  assert.equal(readFileSync(join(cwd, "ledger.txt"), "utf8"), "base\neffect\n");
  assert.equal(git(cwd, "status", "--porcelain"), "");
}

test("lost transport output after a commit stops before retry/fallback and leaves verifiable work", async (t) => {
  const f = fixture(t);
  const out = await run(f, ({ cwd }) => {
    append(cwd);
    throw new Error("Connection error: output lost after commit");
  }, { ...f.pinned, schema });
  assertRecovery(out, /Connection error/);
  assertOneCommit(f, f.path);
  assert.equal(out.record.worktree, f.path);
  assert.equal(out.record.committed, git(f.path, "rev-parse", "HEAD"));
  assert.equal(out.record.branch, "task");
  assert.equal(git(f.repo, "rev-parse", "HEAD"), f.base);
});

test("first schema correction cannot replay committed work", async (t) => {
  const f = fixture(t);
  const out = await run(f, ({ cwd }, n) => {
    append(cwd);
    return n === 1 ? "done but malformed" : valid;
  }, { ...f.pinned, schema });
  assertRecovery(out, /did not match the schema/);
  assertOneCommit(f, f.path);
});

test("schema failure preserves and settles staged, unstaged, and untracked writes once", async (t) => {
  const f = fixture(t);
  const out = await run(f, ({ cwd }) => {
    append(cwd, false);
    git(cwd, "add", "ledger.txt");
    writeFileSync(join(cwd, "new.txt"), "untracked work\n");
    writeFileSync(join(cwd, ".gitignore"), "ignored.txt\nmore-ignored\n");
    return "not json";
  }, { ...f.pinned, schema });
  assertRecovery(out, /schema/);
  assertOneCommit(f, f.path);
  assert.equal(git(f.path, "show", "HEAD:new.txt"), "untracked work");
  assert.equal(git(f.path, "show", "HEAD:.gitignore"), "ignored.txt\nmore-ignored");
});

test("an owned isolated worktree survives a failure after the child commits", async (t) => {
  const f = fixture(t);
  const out = await run(f, ({ cwd }) => {
    append(cwd);
    throw new Error("429 rate limit on final answer");
  }, { isolation: "worktree", schema });
  assertRecovery(out, /429/);
  const cwd = out.calls[0].cwd;
  assert.equal(out.record.worktree, cwd);
  assert(existsSync(cwd));
  assertOneCommit(f, cwd);
  assert.equal(out.record.committed, git(cwd, "rev-parse", "HEAD"));
  assert.match(git(f.repo, "worktree", "list", "--porcelain"), /refs\/heads\/wf\/retry-safety/);
});

test("ignored recovery context survives even when an isolated worktree appears empty", async (t) => {
  const f = fixture(t);
  const out = await run(f, ({ cwd }) => {
    writeFileSync(join(cwd, "ignored.txt"), "recovery context\n");
    throw new Error("Connection error");
  }, { isolation: "worktree" });
  assertRecovery(out, /Connection error/);
  const cwd = out.record.worktree;
  assert.equal(readFileSync(join(cwd, "ignored.txt"), "utf8"), "recovery context\n");
  assert.equal(git(cwd, "status", "--porcelain"), "");
  assert.equal(git(cwd, "rev-parse", "HEAD"), f.base);
  assert.equal(out.record.committed, undefined);
  assert.equal(git(cwd, "branch", "--show-current"), out.record.branch);
});

for (const failure of ["transport", "schema", "model unavailable"]) {
  test(`external bash effect with clean git is not replayed after ${failure} failure`, async (t) => {
    const f = fixture(t);
    const external = join(f.dir, "external-ledger");
    const out = await run(f, ({ cwd }) => {
      execFileSync("bash", ["--noprofile", "--norc", "-c", 'printf "effect\\n" >> "$1"', "retry-test", external], { cwd });
      assert.equal(git(cwd, "status", "--porcelain"), "");
      assert.equal(git(cwd, "rev-parse", "HEAD"), f.base);
      if (failure === "schema") return "not json";
      throw new Error(failure === "transport" ? "Connection error" : unavailable[0]);
    }, { tools: ["bash"], schema });
    assertRecovery(out, failure === "schema" ? /schema/ : failure === "transport" ? /Connection error/ : /No endpoints/);
    assert.equal(readFileSync(external, "utf8"), "effect\n");
    assert.equal(git(f.repo, "status", "--porcelain"), "");
  });
}

for (const message of ["Connection error", ...unavailable]) {
  test(`mutating no-write control still needs recovery: ${message}`, async (t) => {
    const f = fixture(t);
    const out = await run(f, () => { throw new Error(message); }, f.pinned);
    assertRecovery(out, /recovery needed/);
    assert.equal(git(f.path, "status", "--porcelain"), "");
    assert.equal(git(f.path, "rev-parse", "HEAD"), f.base);
    assert.equal(out.record.committed, undefined);
    assert(existsSync(f.path));
  });
}

test("model unavailable after commit does not start the configured backup", async (t) => {
  const f = fixture(t);
  const out = await run(f, ({ cwd }) => {
    append(cwd);
    throw new Error(unavailable[0]);
  }, f.pinned);
  assertRecovery(out, /No endpoints/);
  assertOneCommit(f, f.path);
});

for (const tools of [["write"], ["class"], ["unknown_tool"]]) {
  test(`${tools[0]} is not a read-only replay capability`, async (t) => {
    const f = fixture(t);
    const out = await run(f, () => "not json", { tools, schema });
    assertRecovery(out, /schema/);
  });
}

test("empty unstructured output after commit is a recovery-needed failure", async (t) => {
  const f = fixture(t);
  const out = await run(f, ({ cwd }) => { append(cwd); return "  \n"; }, f.pinned);
  assertRecovery(out, /produced no answer/);
  assertOneCommit(f, f.path);
});

test("a rejected preservation commit retains work, branch, and original failure", async (t) => {
  const f = fixture(t);
  const hooks = join(f.dir, "hooks");
  mkdirSync(hooks);
  writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(hooks, "pre-commit"), 0o755);
  git(f.repo, "config", "core.hooksPath", hooks);
  const out = await run(f, ({ cwd }) => {
    append(cwd, false);
    throw new Error("Connection error");
  }, { isolation: "worktree", schema });
  assertRecovery(out, /Connection error/);
  const cwd = out.record.worktree;
  assert.equal(readFileSync(join(cwd, "ledger.txt"), "utf8"), "base\neffect\n");
  assert.match(git(cwd, "status", "--porcelain"), /ledger\.txt/);
  assert.equal(git(cwd, "rev-parse", "HEAD"), f.base);
  assert(out.logs.some((line) => /could not commit/.test(line)));
});

test("failure returns the actual preserved branch if the child changed branches", async (t) => {
  const f = fixture(t);
  const out = await run(f, ({ cwd }) => {
    git(cwd, "checkout", "-b", "unexpected");
    append(cwd);
    throw new Error("Connection error");
  }, f.pinned);
  assertRecovery(out, /Connection error/);
  assert.equal(out.record.branch, "unexpected");
  assertOneCommit(f, f.path);
});

for (const kind of ["default", "no tools", "explicit", "pinned read-only", "isolated read-only"]) {
  test(`${kind} transport retries remain safe and successful`, async (t) => {
    const f = fixture(t);
    const opts = kind === "no tools" ? { tools: [] }
      : kind === "explicit" ? { tools: ["read"] }
      : kind === "pinned read-only" ? { ...f.pinned, tools: READ_ONLY_TOOLS }
      : kind === "isolated read-only" ? { isolation: "worktree", tools: ["read"] } : {};
    const out = await run(f, (_task, n) => {
      if (n === 1) throw new Error("Connection error");
      return "safe answer";
    }, opts);
    assert.equal(out.value, "safe answer");
    assert.equal(out.record.status, "ok");
    assert.equal(out.record.retries, 1);
    assert.equal(out.record.recoveryNeeded, undefined);
    assert.equal(out.calls.length, 2);
    assert.equal(out.calls[0].prompt, out.calls[1].prompt);
    assert.equal(out.calls[0].env.UNDER_ALLOW_NO_TOOLS, "1");
    if (kind === "no tools") {
      assert(out.calls.every(({ args }) => args.includes("--no-tools") && !args.includes("--tools")));
    }
    assert.equal(git(f.repo, "rev-parse", "HEAD"), f.base);
  });
}

test("read-only transport falls back after bounded retries with correct model accounting", async (t) => {
  const f = fixture(t);
  const out = await run(f, ({ args }) => {
    if (!args.includes("last/model")) throw new Error("503 overloaded");
    return "safe answer";
  });
  assert.equal(out.value, "safe answer");
  assert.equal(out.calls.length, 5);
  assert.equal(out.record.retries, 2);
  assert.equal(out.record.fallbackModel, "last/model");
  assert.equal(out.record.model, "last/model");
  assert.deepEqual(out.calls.map(({ args }) => args.at(-1)), ["primary/model", "primary/model", "backup/model", "backup/model", "last/model"]);
});

for (const message of unavailable) {
  test(`read-only model unavailable skips backoff and uses fallback: ${message}`, async (t) => {
    const f = fixture(t);
    const out = await run(f, (_task, n) => {
      if (n === 1) throw new Error(message);
      return "safe answer";
    });
    assert.equal(out.value, "safe answer");
    assert.equal(out.calls.length, 2);
    assert.equal(out.record.retries, undefined);
    assert.equal(out.record.fallbackModel, "backup/model");
  });
}

test("read-only schema correction succeeds and carries exact violations", async (t) => {
  const f = fixture(t);
  const out = await run(f, (_task, n) => n === 1 ? "not json" : valid, { schema });
  assert.deepEqual(out.value, { ok: true });
  assert.equal(out.calls.length, 2);
  assert.match(out.calls[1].prompt, /did not satisfy/);
  assert.match(out.calls[1].prompt, /Your previous answer was:\nnot json/);
  assert.equal(out.record.recoveryNeeded, undefined);
});

for (const kind of ["default", "no tools", "pinned read-only"]) {
  test(`${kind} schema fallback is retained`, async (t) => {
    const f = fixture(t);
    const opts = kind === "no tools" ? { tools: [] }
      : kind === "pinned read-only" ? { ...f.pinned, tools: ["read"] } : {};
    const out = await run(f, ({ args }) => args.includes("backup/model") ? valid : "not json", { ...opts, schema });
    assert.deepEqual(out.value, { ok: true });
    assert.equal(out.calls.length, 3);
    assert.equal(out.record.fallbackModel, "backup/model");
    assert.equal(out.record.recoveryNeeded, undefined);
  });
}

test("read-only schema exhaustion terminates without a recovery-needed marker", async (t) => {
  const f = fixture(t);
  const out = await run(f, () => "not json", { schema });
  assert.equal(out.value, null);
  assert.equal(out.record.status, "failed");
  assert.equal(out.calls.length, 4);
  assert.match(out.record.error, /never matched the schema/);
  assert.equal(out.record.recoveryNeeded, undefined);
});

test("a non-transient read-only failure is not replayed", async (t) => {
  const f = fixture(t);
  const out = await run(f, () => { throw new Error("TypeError: invalid input"); });
  assert.equal(out.value, null);
  assert.equal(out.record.status, "failed");
  assert.equal(out.calls.length, 1);
  assert.equal(out.record.recoveryNeeded, undefined);
});

test("valid mutating and no-write answers still succeed without replay", async (t) => {
  for (const write of [false, true]) {
    const f = fixture(t);
    const out = await run(f, ({ cwd }) => {
      if (write) append(cwd, false);
      return valid;
    }, { ...f.pinned, schema });
    assert.deepEqual(out.value, { ok: true });
    assert.equal(out.record.status, "ok");
    assert.equal(out.record.recoveryNeeded, undefined);
    assert.equal(out.calls.length, 1);
    if (write) assertOneCommit(f, f.path);
    else assert.equal(git(f.path, "rev-parse", "HEAD"), f.base);
  }
});

test("schema extraction and coercion still accept a mutating answer without correction", async (t) => {
  const f = fixture(t);
  const out = await run(f, ({ cwd }) => {
    append(cwd);
    return 'Done.\n```json\n{"ok":"true","extra":"discard me"}\n```';
  }, { ...f.pinned, schema });
  assert.deepEqual(out.value, { ok: true });
  assert.equal(out.record.status, "ok");
  assert.equal(out.record.recoveryNeeded, undefined);
  assert.equal(out.calls.length, 1);
  assertOneCommit(f, f.path);
});

test("recovery-needed failure releases its endpoint slot exactly once", async (t) => {
  const f = fixture(t);
  let released = 0;
  const pool = { pick: () => ({ entry: { label: "test", args: [] }, release: () => released++ }) };
  const out = await run(f, () => { throw new Error("Connection error"); }, f.pinned, { defaultModel: undefined, pool });
  assertRecovery(out, /Connection error/);
  assert.equal(released, 1);
});
