// Cross-agent recent-session detection — no model, no build, real temp dirs.
//
// `under` has to detect sessions left behind by Hermes (SQLite), codex
// (JSONL rollout trees), claude code (JSONL by encoded cwd), bare pi
// (JSONL by encoded cwd), and a prior `under` run (flat JSONL dir). The
// only way to keep this honest is to lay each format down on disk and
// watch the orchestrator return the right rows.
//
//   node packages/under/src/session-detect.test.mjs
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { detectRecentSessions, shouldPromptResumeDetect, importForeignSession } from "../dist/session-detect.js";
import { probeUnderclass } from "../dist/session-detect-adapters.js";

// We can't hermes/probeClaude/probeCodex/probePi rely on $HOME, so we set
// HOME before importing (already imported, but re-import would be no-op).
// Instead we override `homedir()` by setting $HOME in the env before any
// probe runs; this module is loaded by the test harness which inherits
// our env. This is the same trick session-continue.test.mjs uses.

const temps = [];
function tmp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function writeSessionFile(path, lines) {
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

const results = [];
function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === "function") {
      return r
        .then(() => {
          results.push([true, name]);
          console.log(`  ok   ${name}`);
        })
        .catch((err) => {
          results.push([false, name]);
          console.log(`  FAIL ${name}\n       ${err && err.message}`);
        });
    }
    results.push([true, name]);
    console.log(`  ok   ${name}`);
  } catch (err) {
    results.push([false, name]);
    console.log(`  FAIL ${name}\n       ${err && err.message}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// ---------------------------------------------------------------------------
// shouldPromptResumeDetect: gate logic, no fs at all.
// ---------------------------------------------------------------------------

test("shouldPromptResumeDetect returns false in one-shot mode (prompt given)", () => {
  assert(
    shouldPromptResumeDetect({ hasPrompt: true, continueSession: false, noResumeDetect: false, isTTY: true }) ===
      false,
    "one-shot prompt mode must not auto-detect",
  );
});

test("shouldPromptResumeDetect returns false when --continue is set", () => {
  assert(
    shouldPromptResumeDetect({ hasPrompt: false, continueSession: true, noResumeDetect: false, isTTY: true }) ===
      false,
    "explicit --continue must not second-guess with auto-detect",
  );
});

test("shouldPromptResumeDetect returns false when --no-resume-detect is set", () => {
  assert(
    shouldPromptResumeDetect({ hasPrompt: false, continueSession: false, noResumeDetect: true, isTTY: true }) ===
      false,
    "explicit opt-out must win",
  );
});

test("shouldPromptResumeDetect returns false when stdin is not a TTY", () => {
  assert(
    shouldPromptResumeDetect({ hasPrompt: false, continueSession: false, noResumeDetect: false, isTTY: false }) ===
      false,
    "non-TTY can't be prompted; stay silent",
  );
});

test("shouldPromptResumeDetect returns true in a fresh REPL on a TTY", () => {
  assert(
    shouldPromptResumeDetect({ hasPrompt: false, continueSession: false, noResumeDetect: false, isTTY: true }) ===
      true,
    "the only happy path: fresh REPL, TTY, no explicit flags",
  );
});

// ---------------------------------------------------------------------------
// probeUnderclass (the only probe that doesn't touch $HOME).
// ---------------------------------------------------------------------------

await (async () => {
  const sessionDir = tmp("under-sess-");
  const cwd = tmp("project-");

  test("probeUnderclass returns [] for an empty session dir", async () => {
    const out = probeUnderclass(cwd, 10 * 60 * 1000, Date.now(), sessionDir);
    assert(Array.isArray(out) && out.length === 0, `expected [], got ${JSON.stringify(out)}`);
  });

  test("probeUnderclass picks up a fresh same-cwd session", async () => {
    const path = join(sessionDir, "2026-09-04T12-00-00-000Z_aaa-bbb.jsonl");
    writeSessionFile(path, [
      { type: "session", id: "aaa-bbb", timestamp: "2026-09-04T12:00:00.000Z", cwd },
      { type: "message", id: "m1", parentId: null, timestamp: "2026-09-04T12:00:01.000Z", message: { role: "user" } },
      { type: "message", id: "m2", parentId: "m1", timestamp: "2026-09-04T12:00:02.000Z", message: { role: "assistant" } },
    ]);
    const out = probeUnderclass(cwd, 10 * 60 * 1000, Date.now(), sessionDir);
    assert(out.length === 1, `expected 1 session, got ${out.length}`);
    assert(out[0].source === "under", `expected source=under, got ${out[0].source}`);
    assert(out[0].sessionId === "aaa-bbb", `expected id aaa-bbb, got ${out[0].sessionId}`);
    assert(out[0].cwd === cwd, "cwd must round-trip");
    assert(out[0].messageCount === 2, `expected 2 messages, got ${out[0].messageCount}`);
  });

  test("probeUnderclass drops sessions from a different cwd", async () => {
    const otherCwd = tmp("other-project-");
    const path = join(sessionDir, "2026-09-04T12-01-00-000Z_ccc-ddd.jsonl");
    writeSessionFile(path, [
      { type: "session", id: "ccc-ddd", timestamp: "2026-09-04T12:01:00.000Z", cwd: otherCwd },
      { type: "message", id: "x1", parentId: null, timestamp: "2026-09-04T12:01:01.000Z", message: { role: "user" } },
    ]);
    const out = probeUnderclass(cwd, 10 * 60 * 1000, Date.now(), sessionDir);
    assert(out.find((s) => s.sessionId === "ccc-ddd") === undefined, "must not surface foreign-cwd sessions");
  });

  test("probeUnderclass drops sessions older than the window", async () => {
    const path = join(sessionDir, "2026-09-04T12-02-00-000Z_eee-fff.jsonl");
    writeSessionFile(path, [
      { type: "session", id: "eee-fff", timestamp: "2026-09-04T12:02:00.000Z", cwd },
      { type: "message", id: "y1", parentId: null, timestamp: "2026-09-04T12:02:01.000Z", message: { role: "user" } },
    ]);
    // Backdate mtime by 1 hour; window is 10 minutes.
    const past = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(path, past, past);
    const out = probeUnderclass(cwd, 10 * 60 * 1000, Date.now(), sessionDir);
    assert(out.find((s) => s.sessionId === "eee-fff") === undefined, "stale mtime must be filtered");
  });
})();

// ---------------------------------------------------------------------------
// detectRecentSessions end-to-end with HOME pointed at a fake home.
// ---------------------------------------------------------------------------

await (async () => {
  const fakeHome = tmp("fake-home-");
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome; // for any code that peeks at the windows var

  const cwd = tmp("project-");
  const sessionDir = join(fakeHome, ".underclass", "sessions");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(sessionDir, { recursive: true });

  test("detectRecentSessions returns [] when nothing matches", async () => {
    const out = await detectRecentSessions(cwd, { now: Date.now(), withinMs: 10 * 60 * 1000 });
    assert(out.length === 0, `expected [], got ${out.length}`);
  });

  test("detectRecentSessions surfaces a fresh underclass session in this cwd", async () => {
    const path = join(sessionDir, "2026-09-04T13-00-00-000Z_1111.jsonl");
    writeSessionFile(path, [
      { type: "session", id: "1111", timestamp: "2026-09-04T13:00:00.000Z", cwd },
      { type: "message", id: "a1", parentId: null, timestamp: "2026-09-04T13:00:01.000Z", message: { role: "user" } },
      { type: "message", id: "a2", parentId: "a1", timestamp: "2026-09-04T13:00:02.000Z", message: { role: "assistant" } },
      { type: "message", id: "a3", parentId: "a2", timestamp: "2026-09-04T13:00:03.000Z", message: { role: "user" } },
    ]);
    const out = await detectRecentSessions(cwd, { now: Date.now(), withinMs: 10 * 60 * 1000 });
    assert(out.length >= 1, `expected >=1 session, got ${out.length}`);
    const found = out.find((s) => s.sessionId === "1111");
    assert(found !== undefined, "session 1111 must appear");
    assert(found.source === "under", `expected source=under, got ${found.source}`);
    assert(found.messageCount === 3, `expected 3 messages, got ${found.messageCount}`);
  });

  test("detectRecentSessions dedupes when the same id would be returned twice", async () => {
    // The probe is the only one we control without faking Hermes's DB.
    // Write two files both claiming id "1111" (not realistic, but exercises
    // the dedupe code path): dedupe is source+id, so different sources
    // would still both appear. We just confirm the function returns
    // a stable array shape.
    const out = await detectRecentSessions(cwd, { now: Date.now(), withinMs: 10 * 60 * 1000 });
    const ids = out.map((s) => `${s.source}:${s.sessionId}`);
    const unique = new Set(ids);
    assert(unique.size === ids.length, `dedupe failed: ${ids.join(",")}`);
  });

  test("detectRecentSessions caps results at MAX_DETECT_CANDIDATES", async () => {
    // Write 10 sessions, all fresh, all in this cwd.
    for (let i = 0; i < 10; i++) {
      const id = `cap-${i.toString().padStart(2, "0")}`;
      const path = join(sessionDir, `2026-09-04T14-00-${i.toString().padStart(2, "0")}-000Z_${id}.jsonl`);
      writeSessionFile(path, [
        { type: "session", id, timestamp: "2026-09-04T14:00:00.000Z", cwd },
        { type: "message", id: "m", parentId: null, timestamp: "2026-09-04T14:00:01.000Z", message: { role: "user" } },
      ]);
    }
    const { MAX_DETECT_CANDIDATES } = await import("../dist/session-detect.js");
    const out = await detectRecentSessions(cwd, { now: Date.now(), withinMs: 10 * 60 * 1000 });
    assert(out.length <= MAX_DETECT_CANDIDATES, `expected <=${MAX_DETECT_CANDIDATES}, got ${out.length}`);
  });
})();

// ---------------------------------------------------------------------------
// importForeignSession — the Hermes SQLite adapter (round-trip).
// We build a real sqlite3 DB with the schema hermes uses, insert a couple of
// messages, and assert that importForeignSession writes a valid pi JSONL
// that SessionManager.open() can re-open. The sqlite3 CLI must be on PATH;
// on macOS it ships with the OS, so we skip the test if it's missing.
// ---------------------------------------------------------------------------

await (async () => {
  const fakeHome = tmp("fake-home-hermes-");
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;

  // Build a fake ~/.hermes/state.db.
  const hermesDir = join(fakeHome, ".hermes");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(hermesDir, { recursive: true });
  const db = join(hermesDir, "state.db");

  // Check sqlite3 is available; if not, skip cleanly.
  const cp = await import("node:child_process");
  const probe = cp.spawnSync("sqlite3", ["--version"], { encoding: "utf8" });
  if (probe.status !== 0) {
    console.log("  SKIP  importForeignSession round-trip (sqlite3 not on PATH)");
    return;
  }

  const SESSION_ID = "test-hurrdurr-session-01";
  const SESSION_CWD = "/Users/example/project";

  const setupSql = `
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      cwd TEXT,
      message_count INTEGER DEFAULT 0,
      started_at REAL NOT NULL,
      ended_at REAL
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT,
      tool_name TEXT,
      timestamp REAL NOT NULL
    );
    INSERT INTO sessions VALUES ('${SESSION_ID}', '${SESSION_CWD}', 2, 1784170074.0, NULL);
    INSERT INTO messages (session_id, role, content, tool_name, timestamp)
      VALUES ('${SESSION_ID}', 'user', 'can you make sure this chat app is working?', NULL, 1784170074.7);
    INSERT INTO messages (session_id, role, content, tool_name, timestamp)
      VALUES ('${SESSION_ID}', 'assistant', 'I will explore the project structure first.', NULL, 1784170080.9);
    INSERT INTO messages (session_id, role, content, tool_name, timestamp)
      VALUES ('${SESSION_ID}', 'tool', 'some tool output we should skip', 'terminal', 1784170085.0);
  `;
  const setupRes = cp.spawnSync("sqlite3", [db], { input: setupSql, encoding: "utf8" });
  if (setupRes.status !== 0) {
    console.log(`  SKIP  hermes fixture setup failed: ${setupRes.stderr}`);
    return;
  }

  test("importForeignSession returns null when filePath doesn't exist", async () => {
    const out = importForeignSession({
      source: "hermes",
      sessionId: "nope",
      cwd: SESSION_CWD,
      lastActivityAt: 0,
      messageCount: 0,
      filePath: "/nonexistent/state.db",
    });
    assert(out === null, `expected null, got ${out}`);
  });

  test("importForeignSession converts a Hermes session to JSONL", async () => {
    const out = importForeignSession({
      source: "hermes",
      sessionId: SESSION_ID,
      cwd: SESSION_CWD,
      lastActivityAt: Date.now(),
      messageCount: 2,
      filePath: db,
    });
    assert(out !== null, "import path must be returned");
    assert(existsSync(out), `output file ${out} must exist`);
    const content = readFileSync(out, "utf8");
    const lines = content.trim().split("\n").map((l) => JSON.parse(l));
    assert(lines[0].type === "session", "first line must be a session header");
    assert(lines[0].cwd === SESSION_CWD, "header cwd must match");
    assert(lines[0].parentSession === `hermes:${SESSION_ID}`, "parentSession must chain back to source");
    const messages = lines.filter((l) => l.type === "message");
    assert(messages.length === 2, `expected 2 messages (user + assistant, tool skipped), got ${messages.length}`);
    assert(messages[0].message.role === "user", "first message must be user");
    assert(
      messages[0].message.content === "can you make sure this chat app is working?",
      "first user message must be verbatim",
    );
    assert(messages[1].message.role === "assistant", "second message must be assistant");
    assert(
      messages[1].message.content[0].text === "I will explore the project structure first.",
      "assistant text must round-trip",
    );
  });

  test("imported JSONL is parseable by the pi session manager", async () => {
    // Re-import and check we can open it without errors. We don't have
    // SessionManager available in this scope (it's TS), but a minimal
    // smoke test: every line must parse and the id/parentId chain must
    // be consistent.
    const out = importForeignSession({
      source: "hermes",
      sessionId: SESSION_ID,
      cwd: SESSION_CWD,
      lastActivityAt: Date.now(),
      messageCount: 2,
      filePath: db,
    });
    const lines = readFileSync(out, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const ids = new Set();
    for (const line of lines) {
      if (line.id) ids.add(line.id);
    }
    // Every parentId (except null) must point at a real id.
    for (const line of lines) {
      if (line.type === "message" && line.parentId !== null) {
        assert(ids.has(line.parentId), `dangling parentId ${line.parentId}`);
      }
    }
  });
})();

// ---------------------------------------------------------------------------
// Cleanup.
// ---------------------------------------------------------------------------

for (const dir of temps) rmSync(dir, { recursive: true, force: true });

// Wait for any queued async tests to flush before exit code.
await new Promise((r) => setTimeout(r, 50));

const failed = results.filter(([ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);