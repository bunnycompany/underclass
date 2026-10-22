// under --continue regression: proves the exact SessionManager integration
// index.ts relies on for session resume -- real temp dirs, the real pi SDK
// class, no model, no build needed.
//
// under's sessionDir is a single flat ~/.underclass/sessions shared across
// every project (join(underDir(), "sessions") in index.ts), unlike pi's own
// default of one subdirectory per cwd. SessionManager.continueRecent()'s cwd
// filter only activates because that sessionDir differs from pi's default
// (session-manager.js: `filterCwd = sessionDir !== undefined && dir !==
// getDefaultSessionDirPath(cwd)`) -- so this is genuinely load-bearing: if
// under's sessionDir computation ever changed to match pi's default layout,
// the filter would silently stop applying and --continue in one project could
// resume a session from an unrelated one.
//   node packages/under/src/session-continue.test.mjs
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const temps = [];
function tmp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
function userMessage(text) {
  return { role: "user", content: text, timestamp: Date.now() };
}
// pi's own SessionManager withholds the file entirely until the first
// assistant message arrives (session-manager.js's `_persist`, `hasAssistant`
// check) -- a session where the user typed something but got no reply never
// touches disk. So a "real turn" for resume purposes needs both messages.
function assistantMessage(text) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "test",
    provider: "test",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}
function turn(sm, userText, assistantText) {
  sm.appendMessage(userMessage(userText));
  sm.appendMessage(assistantMessage(assistantText));
}
function messageCount(sm) {
  return sm.getEntries().filter((e) => e.type === "message").length;
}

const results = [];
function test(name, fn) {
  try {
    fn();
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

// One flat session dir shared by every project, matching index.ts exactly.
const sessionDir = tmp("under-sessions-");
const projectA = tmp("project-a-");
const projectB = tmp("project-b-");

test("--continue with no prior session in this cwd starts fresh, not just any match", () => {
  const sm = SessionManager.continueRecent(projectA, sessionDir);
  assert(messageCount(sm) === 0, "a first run must have no prior messages");
});

test("--continue after a real turn resumes the same session, same cwd", () => {
  const first = SessionManager.create(projectA, sessionDir);
  turn(first, "hello", "hi there");
  turn(first, "and again", "still here");

  const resumed = SessionManager.continueRecent(projectA, sessionDir);
  assert(resumed.getSessionId() === first.getSessionId(), "must resume the same session id");
  assert(messageCount(resumed) === 4, `expected 4 prior messages (2 turns), got ${messageCount(resumed)}`);
});

test("--continue never crosses projects sharing one flat sessionDir", () => {
  // projectA already has a session with prior turns (previous test); projectB
  // has never been touched. If the cwd filter were silently inert, this
  // would incorrectly resume projectA's session instead of starting fresh.
  const resumed = SessionManager.continueRecent(projectB, sessionDir);
  assert(messageCount(resumed) === 0, `project B must not see project A's history, got ${messageCount(resumed)} messages`);
  assert(resumed.getCwd() === projectB, "the resumed (fresh) session must be scoped to project B's cwd");
});

test("--continue picks the MOST RECENT session when a project has several", () => {
  // Separate this fixture from earlier tests: their sessions can share the
  // newer file's millisecond mtime, leaving no uniquely most-recent session.
  const project = tmp("project-recency-");
  const older = SessionManager.create(project, sessionDir);
  turn(older, "first session", "ack");
  // Backdate deterministically rather than relying on real-time ordering
  // between two fast, sequential file writes.
  const past = new Date(Date.now() - 60_000);
  utimesSync(older.getSessionFile(), past, past);

  const newer = SessionManager.create(project, sessionDir);
  turn(newer, "second session", "ack");
  const recent = new Date(past.getTime() + 30_000);
  utimesSync(newer.getSessionFile(), recent, recent);

  const resumed = SessionManager.continueRecent(project, sessionDir);
  assert(
    resumed.getSessionId() === newer.getSessionId(),
    "must resume the most recently active session, not just any match for the cwd",
  );
});

test("--continue follows last activity rather than session creation order", () => {
  const project = tmp("project-reactivated-");
  const first = SessionManager.create(project, sessionDir);
  turn(first, "first session", "ack");
  const second = SessionManager.create(project, sessionDir);
  turn(second, "second session", "ack");
  const recent = new Date(Date.now() - 30_000);
  const past = new Date(recent.getTime() - 30_000);
  utimesSync(second.getSessionFile(), past, past);
  utimesSync(first.getSessionFile(), recent, recent);
  assert(SessionManager.continueRecent(project, sessionDir).getSessionId() === first.getSessionId(),
    "the earlier-created session must win when its activity is more recent");
});

for (const dir of temps) rmSync(dir, { recursive: true, force: true });
const failed = results.filter(([ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
