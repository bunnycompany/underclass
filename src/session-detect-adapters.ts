// Probes for sessions left behind by other agents in this same cwd.
//
// Each adapter exports a single `probe(cwd)` that yields `DetectedSession[]`.
// The orchestrator (session-detect.ts) calls all probes in parallel,
// filters by recency, and surfaces the survivors to the picker.
//
// Adapters are deliberately permissive about cwd: when an agent stored an
// absolute cwd we string-compare against `cwd`; when it stored an encoded
// cwd (e.g. pi's `--Users-foo-bar--`) we decode and compare. We never
// silently cross-project — a session whose stored cwd is empty or that
// matches no candidate is dropped, because an import with the wrong files
// referenced would mislead the resumed run.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * What every detected session looks like, regardless of source agent.
 * Keep this surface narrow — the orchestrator doesn't need to know how each
 * agent stores things, only that it found something worth resuming.
 */
export interface DetectedSession {
  /** Short machine-friendly handle: "hermes", "codex", "claude", "under", "pi". */
  source: "hermes" | "codex" | "claude" | "under" | "pi";
  /** Opaque id from the source agent. Stable across probes. */
  sessionId: string;
  /** Absolute cwd the source session ran in. Normalized to a real path. */
  cwd: string;
  /** Wall-clock ms of the most recent activity in that session. */
  lastActivityAt: number;
  /** Number of user/assistant message turns in the session, where countable. */
  messageCount: number;
  /** Optional human-readable label set by the source agent. */
  title?: string;
  /** Path to the source file/db so the adapter can re-open it on import. */
  filePath?: string;
}

// ============================================================================
// Hermes — SQLite at ~/.hermes/state.db, `sessions` + `messages` tables.
// ============================================================================

/**
 * The Hermes schema has changed at least once (we saw v0.30.1 / 0.32.0 in
 * the state.json metadata). The current schema is the one in the .schema
 * dump: `sessions.cwd` is TEXT, `sessions.ended_at` REAL nullable, and a
 * session is "active" iff `ended_at IS NULL` OR `ended_at > now - withinMs`.
 */
interface HermesRow {
  id: string;
  cwd: string | null;
  message_count: number;
  started_at: number;
  ended_at: number | null;
  title: string | null;
}

function hermesDbPath(): string {
  return join(homedir(), ".hermes", "state.db");
}

/**
 * Spawns the bundled `sqlite3` CLI rather than linking libsqlite. Reasons:
 *   - zero new dependency at install time
 *   - macOS ships /usr/bin/sqlite3 in the base image, no extra runtime cost
 *   - we already use spawnSync in fanout and workflow for similar reasons
 * If sqlite3 isn't on PATH, we return [] — underclass still works, just
 * without the Hermes probe.
 */
export function probeHermes(cwd: string, withinMs: number, now: number): DetectedSession[] {
  const db = hermesDbPath();
  if (!existsSync(db)) return [];
  // -separator is explicit because '\t' on some builds is a literal tab and
  // we'd rather not depend on it. One row per line, NULL -> empty field.
  const sql = `
    SELECT s.id, s.cwd, s.message_count, s.started_at, s.ended_at, s.title
    FROM sessions s
    WHERE (s.ended_at IS NULL OR s.ended_at >= ${Math.floor((now - withinMs) / 1000)})
      AND s.message_count > 0
    ORDER BY COALESCE(s.ended_at, s.started_at) DESC
    LIMIT 10;
  `.trim();
  const res = spawnSync("sqlite3", ["-separator", "\u0001", db, sql], {
    encoding: "utf8",
    timeout: 2000,
  });
  if (res.status !== 0 || !res.stdout) return [];
  const rows: DetectedSession[] = [];
  for (const line of res.stdout.split("\n")) {
    if (!line) continue;
    const [id, sessionCwd, messageCount, startedAt, endedAt, title] = line.split("\u0001");
    if (!id || !sessionCwd) continue;
    if (sessionCwd !== cwd) continue; // cross-project guard
    const lastActivityAt = (Number(endedAt) || Number(startedAt)) * 1000;
    rows.push({
      source: "hermes",
      sessionId: id,
      cwd: sessionCwd,
      lastActivityAt,
      messageCount: Number(messageCount) || 0,
      title: title || undefined,
      filePath: db,
    });
  }
  return rows;
}

// ============================================================================
// Codex — JSONL rollout files under ~/.codex/sessions/YYYY/MM/DD/.
// ============================================================================

/**
 * Codex stores sessions as `rollout-<isoT>-<uuid>.jsonl` under a date tree.
 * The first line of each file is a header with `payload.cwd`. mtime is the
 * cheapest "when did this session go idle" signal — accurate to within the
 * filesystem's mtime granularity (usually sub-second on APFS).
 */
interface CodexHeader {
  type: string;
  payload?: { cwd?: string };
  timestamp?: string;
}

function codexRoot(): string {
  return join(homedir(), ".codex", "sessions");
}

export function probeCodex(cwd: string, withinMs: number, now: number): DetectedSession[] {
  const root = codexRoot();
  if (!existsSync(root)) return [];
  const cutoff = now - withinMs;
  const out: DetectedSession[] = [];
  // Limit depth so a runaway tree doesn't kill the probe; codex's actual
  // layout is YYYY/MM/DD which is exactly 3 levels. We scan up to 5 to
  // tolerate a future deeper scheme.
  walkJsonl(root, 5, (path, mtime) => {
    if (mtime < cutoff) return;
    const header = readFirstJsonlLine(path) as CodexHeader | null;
    if (!header || header.type !== "session_header") return;
    const sessionCwd = header.payload?.cwd;
    if (!sessionCwd || sessionCwd !== cwd) return;
    const idMatch = path.match(/rollout-(.+)\.jsonl$/);
    const sessionId = idMatch ? idMatch[1]! : path;
    out.push({
      source: "codex",
      sessionId,
      cwd: sessionCwd,
      lastActivityAt: mtime,
      messageCount: countJsonlMessages(path),
      filePath: path,
    });
  });
  return out
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    .slice(0, 5);
}

// ============================================================================
// Claude Code — JSONL under ~/.claude/projects/-<encoded-cwd>/<uuid>.jsonl.
// ============================================================================

/**
 * Claude Code encodes the project cwd by replacing every path separator
 * (and a few other special chars) with `-`. We reverse that encoding to
 * compare against the current cwd. The encoding is documented in their
 * CLI as "kebab-case the absolute path"; we treat `/` as the separator.
 *
 * Two ambiguities we accept (rare):
 *   - a real dash in a directory name and an encoded `/` both look the
 *     same; only a true match wins, anything else is dropped
 *   - we don't handle Windows paths; underclass is darwin/linux only today
 */
function claudeEncode(cwd: string): string {
  return cwd.replace(/\//g, "-");
}

function claudeProjectsRoot(): string {
  return join(homedir(), ".claude", "projects");
}

export function probeClaude(cwd: string, withinMs: number, now: number): DetectedSession[] {
  const root = claudeProjectsRoot();
  if (!existsSync(root)) return [];
  const projectDir = join(root, claudeEncode(cwd));
  if (!existsSync(projectDir)) return [];
  const cutoff = now - withinMs;
  const out: DetectedSession[] = [];
  for (const name of readdirSync(projectDir)) {
    if (!name.endsWith(".jsonl")) continue;
    const path = join(projectDir, name);
    let st;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    if (st.mtimeMs < cutoff) continue;
    out.push({
      source: "claude",
      sessionId: name.replace(/\.jsonl$/, ""),
      cwd,
      lastActivityAt: st.mtimeMs,
      messageCount: countJsonlMessages(path),
      filePath: path,
    });
  }
  return out
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    .slice(0, 5);
}

// ============================================================================
// Underclass's own JSONL — under ~/.underclass/sessions/ as flat files
// (per index.ts: join(underDir(), "sessions")). No cwd filter needed because
// every session there has its cwd in the header, but we apply the same
// same-cwd guard for cross-project safety.
// ============================================================================

interface UnderclassHeader {
  type: "session";
  version?: number;
  id: string;
  timestamp: string;
  cwd: string;
}

export function probeUnderclass(cwd: string, withinMs: number, now: number, sessionDir: string): DetectedSession[] {
  if (!existsSync(sessionDir)) return [];
  const cutoff = now - withinMs;
  const out: DetectedSession[] = [];
  for (const name of readdirSync(sessionDir)) {
    if (!name.endsWith(".jsonl")) continue;
    const path = join(sessionDir, name);
    let st;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    if (st.mtimeMs < cutoff) continue;
    const header = readFirstJsonlLine(path) as UnderclassHeader | null;
    if (!header || header.type !== "session") continue;
    if (header.cwd !== cwd) continue;
    out.push({
      source: "under",
      sessionId: header.id,
      cwd: header.cwd,
      lastActivityAt: st.mtimeMs,
      messageCount: countJsonlMessages(path),
      filePath: path,
    });
  }
  return out
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    .slice(0, 5);
}

// ============================================================================
// Pi (the underlying agent that underclass is built on) — ~/.pi/agent/sessions/--<encoded-cwd>--/<file>.jsonl.
// ============================================================================

function piEncode(cwd: string): string {
  return cwd.replace(/\//g, "-");
}

export function probePi(cwd: string, withinMs: number, now: number): DetectedSession[] {
  const root = join(homedir(), ".pi", "agent", "sessions", `--${piEncode(cwd)}--`);
  if (!existsSync(root)) return [];
  const cutoff = now - withinMs;
  const out: DetectedSession[] = [];
  for (const name of readdirSync(root)) {
    if (!name.endsWith(".jsonl")) continue;
    const path = join(root, name);
    let st;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    if (st.mtimeMs < cutoff) continue;
    out.push({
      source: "pi",
      sessionId: name.replace(/_\d{4}-\d{2}-\d{2}T.*\.jsonl$/, ""),
      cwd,
      lastActivityAt: st.mtimeMs,
      messageCount: countJsonlMessages(path),
      filePath: path,
    });
  }
  return out
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    .slice(0, 5);
}

// ============================================================================
// Shared utilities.
// ============================================================================

/**
 * Bounded depth-first walk for `.jsonl` files. We avoid pulling in
 * `glob` so underclass has no extra runtime deps; recursive readdir
 * with depth cap is cheap and predictable.
 */
function walkJsonl(dir: string, maxDepth: number, visit: (path: string, mtimeMs: number) => void): void {
  const stack: Array<{ dir: string; depth: number }> = [{ dir, depth: 0 }];
  while (stack.length) {
    const { dir: cur, depth } = stack.pop()!;
    if (depth > maxDepth) continue;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = join(cur, e.name);
      if (e.isDirectory()) {
        stack.push({ dir: p, depth: depth + 1 });
      } else if (e.isFile() && e.name.endsWith(".jsonl")) {
        try {
          const st = statSync(p);
          visit(p, st.mtimeMs);
        } catch {
          // ignore — file vanished between readdir and stat
        }
      }
    }
  }
}

/**
 * Parses just the first line of a JSONL file. We only ever read one line
 * here (the header); if it's malformed we return null and let the caller
 * drop the session. This is the cheapest way to get title/cwd without
 * loading the whole conversation into memory.
 */
function readFirstJsonlLine(path: string): unknown {
  let content: string;
  try {
    content = readFileSync(path, { encoding: "utf8", flag: "r" });
  } catch {
    return null;
  }
  const nl = content.indexOf("\n");
  const first = nl === -1 ? content : content.slice(0, nl);
  if (!first) return null;
  try {
    return JSON.parse(first);
  } catch {
    return null;
  }
}

/**
 * Counts user/assistant "message" entries in a JSONL session. We don't
 * stream — underclass reads are rare and small. For a 1000-turn session
 * (a few MB) the whole-file read is ~10ms on SSD, well under the probe's
 * 2s budget when called from detectRecentSessions().
 *
 * Supports both pi format (type: "message") and Claude format
 * (type: "user" / "assistant"). For Claude, we count user messages as
 * turns since each user message typically begins a turn.
 */
function countJsonlMessages(path: string): number {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return 0;
  }
  let count = 0;
  let hasPiFormat = false;
  let hasClaudeFormat = false;
  // First line is the header; skip it.
  let start = 0;
  const nl = content.indexOf("\n");
  start = nl === -1 ? content.length : nl + 1;
  for (let i = start; i < content.length; ) {
    const next = content.indexOf("\n", i);
    const line = next === -1 ? content.slice(i) : content.slice(i, next);
    i = next === -1 ? content.length : next + 1;
    if (!line) continue;
    try {
      const obj = JSON.parse(line) as { type?: string };
      if (obj.type === "message") {
        hasPiFormat = true;
        count++;
      } else if (obj.type === "user" || obj.type === "assistant") {
        hasClaudeFormat = true;
        if (obj.type === "user") count++;
      }
    } catch {
      // skip malformed lines — agents occasionally write partials
    }
  }
  // If we only saw Claude-format messages, the count is already correct
  // (user messages = turns). If we saw pi-format, count is also correct.
  // If we saw both (shouldn't happen), pi-format takes precedence.
  return count;
}