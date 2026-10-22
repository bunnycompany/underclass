// Cross-agent recent-session detection.
//
// When the user starts `under` in a cwd where another agent (Hermes, codex,
// claude code, an earlier `under`, or a bare pi session) recently went
// idle, we offer to pick that thread back up. The probe is cheap (a few
// `stat`s plus a handful of header reads) and only fires:
//   - in REPL mode (one-shot runs get nothing — they have an explicit task)
//   - when stdin is a TTY (so we can prompt)
//   - when the user has not passed -c/--continue or --no-resume-detect
//
// We deliberately do NOT detect sessions from other cwds. A session that
// ran in /Users/foo/bar should not jump into a session that started in
// /Users/foo/baz — the resumed agent would be looking at the wrong files
// and the user would have to correct it. cwd-match is the single join key.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { underDir } from "./config.js";
import {
  probeClaude,
  probeCodex,
  probeHermes,
  probePi,
  probeUnderclass,
  type DetectedSession,
} from "./session-detect-adapters.js";

/** Default "fresh enough" window: 10 minutes. Long enough that the user
 *  could have alt-tabbed to another terminal, short enough that the detected
 *  session is clearly the recent one, not a relic from yesterday. */
export const DEFAULT_DETECT_WINDOW_MS = 10 * 60 * 1000;

/** Hard cap on the number of candidates we'll show the user. Beyond this
 *  the prompt becomes a list rather than a chooser. */
export const MAX_DETECT_CANDIDATES = 6;

export interface DetectOptions {
  /** Wall-clock cutoff; passed in so tests are deterministic. */
  now?: number;
  /** Override the default 10-minute window. */
  withinMs?: number;
  /** Disable specific probes (tests use this). */
  disableProbes?: ReadonlyArray<"hermes" | "codex" | "claude" | "under" | "pi">;
}

/**
 * Run every probe in parallel against `cwd`, dedupe, and return the most
 * recent matches within the recency window. Order in the result is
 * recency-descending — the picker renders 1-indexed so the most likely
 * choice is `1`.
 */
export async function detectRecentSessions(cwd: string, opts: DetectOptions = {}): Promise<DetectedSession[]> {
  const now = opts.now ?? Date.now();
  const withinMs = opts.withinMs ?? DEFAULT_DETECT_WINDOW_MS;
  const disabled = new Set(opts.disableProbes ?? []);
  const sessionDir = join(underDir(), "sessions");

  const probes: Array<Promise<DetectedSession[]>> = [];
  if (!disabled.has("hermes")) probes.push(Promise.resolve(probeHermes(cwd, withinMs, now)));
  if (!disabled.has("codex")) probes.push(Promise.resolve(probeCodex(cwd, withinMs, now)));
  if (!disabled.has("claude")) probes.push(Promise.resolve(probeClaude(cwd, withinMs, now)));
  if (!disabled.has("under")) probes.push(Promise.resolve(probeUnderclass(cwd, withinMs, now, sessionDir)));
  if (!disabled.has("pi")) probes.push(Promise.resolve(probePi(cwd, withinMs, now)));

  // Probes are synchronous; wrapping in Promise.all keeps the call site
  // uniform if any adapter ever goes async (e.g. for an HTTP-backed source).
  const all = (await Promise.all(probes)).flat();

  // Dedupe by source+sessionId. Two agents writing the same id is
  // vanishingly unlikely; this is mostly for when pi and underclass both
  // end up pointing at the same JSONL (underclass uses the same format).
  const seen = new Set<string>();
  const unique: DetectedSession[] = [];
  for (const s of all) {
    const k = `${s.source}:${s.sessionId}`;
    if (seen.has(k)) continue;
    seen.add(k);
    unique.push(s);
  }

  // Sort newest first, trim to MAX_DETECT_CANDIDATES.
  return unique
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    .slice(0, MAX_DETECT_CANDIDATES);
}

/**
 * Decide whether the REPL entry path should even *consider* asking the
 * user. Three gates: REPL mode, TTY stdin, not already continuing, not
 * already detached via --no-resume-detect. This is the single place to
 * change if we ever want a stricter or looser default.
 */
export interface ShouldPromptContext {
  hasPrompt: boolean;       // true if user passed a prompt on the command line
  continueSession: boolean; // true if -c/--continue was passed
  noResumeDetect: boolean;  // true if --no-resume-detect was passed
  isTTY: boolean;           // true if stdin is a TTY
}

/**
 * `hasPrompt` => one-shot mode; detection is a REPL affordance only.
 * `continueSession` => user already chose to resume — don't second-guess.
 * `noResumeDetect` => explicit opt-out.
 * `!isTTY` => no way to ask, and we shouldn't pretend we offered.
 */
export function shouldPromptResumeDetect(ctx: ShouldPromptContext): boolean {
  if (ctx.hasPrompt) return false;
  if (ctx.continueSession) return false;
  if (ctx.noResumeDetect) return false;
  if (!ctx.isTTY) return false;
  return true;
}

/**
 * Materialize a `DetectedSession` into a path that `SessionManager.open()`
 * can read. For JSONL sources (codex, claude, pi, under) the source file
 * IS the importable path — `open()` reads it in place without copying.
 *
 * For Hermes the source is SQLite, so we have to translate the messages
 * table into pi-compatible JSONL. We write the result into
 * `~/.underclass/sessions/<iso>_<uuid>.jsonl` and return that path.
 * The original Hermes DB is never mutated.
 *
 * Returns `null` on any failure (missing sqlite3, malformed row, etc.).
 * Callers should treat null as "couldn't import; start a fresh session".
 */
export function importForeignSession(s: DetectedSession): string | null {
  if (s.source === "hermes") return importHermesSession(s);
  if (s.source === "claude") return importClaudeSession(s);
  // JSONL-native sources (codex, pi, under) need no conversion.
  if (s.filePath && existsSync(s.filePath)) return s.filePath;
  return null;
}

/**
 * Hermes → JSONL translator. One SQL query joins messages and the session
 * row, ordered by timestamp, and we stream-write each row into pi v3
 * JSONL format. The `id` field is 8 hex chars derived from the SQLite
 * rowid so pi's tree shape (id/parentId linking) is reconstructable.
 *
 * We don't try to preserve Hermes's tool_call structure — pi's tool call
 * message shape (`{ role: 'assistant', content: [{ type: 'toolCall', ... }] }`)
 * is close enough to Hermes's that a 1:1 render would be a separate
 * project. For a "pick up where I left off" resume, the user-visible text
 * is what matters.
 */
function importHermesSession(s: DetectedSession): string | null {
  if (!s.filePath || !existsSync(s.filePath)) return null;
  const sql = `
    SELECT id, role, content, tool_name, timestamp
    FROM messages
    WHERE session_id = '${s.sessionId.replace(/'/g, "''")}'
    ORDER BY timestamp, id;
  `.trim();
  const res = spawnSync("sqlite3", ["-separator", "\u0001", s.filePath, sql], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (res.status !== 0 || !res.stdout) return null;

  const sessionDir = join(underDir(), "sessions");
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  // Use the original Hermes id as a suffix so multiple imports don't collide
  // and the chain is grep-able from the filename alone.
  const now = new Date().toISOString().replace(/[:.]/g, "-");
  const fileName = `${now}_from-hermes-${s.sessionId.slice(0, 8)}.jsonl`;
  const outPath = join(sessionDir, fileName);

  const lines: string[] = [];
  // Header: version 3 with parentSession pointing back at the Hermes id
  // so a future "show me where this came from" can trace it.
  lines.push(
    JSON.stringify({
      type: "session",
      version: 3,
      id: `imported-${s.sessionId.slice(0, 8)}-${Date.now().toString(16)}`,
      timestamp: new Date().toISOString(),
      cwd: s.cwd,
      parentSession: `hermes:${s.sessionId}`,
    }),
  );

  let prevId: string | null = null;
  for (const line of res.stdout.split("\n")) {
    if (!line) continue;
    const [rowId, role, content, toolName, ts] = line.split("\u0001");
    if (!rowId || !role || content == null) continue;
    // 8-hex id from the SQLite rowid. Truncating a hex number to 8 chars
    // is plenty for "this entry's identity within this session"; collisions
    // are theoretically possible at >4M messages but hermes sessions are
    // tiny. If we ever hit one, the entries' parentIds diverge harmlessly.
    const entryId = (Number(rowId) >>> 0).toString(16).padStart(8, "0").slice(0, 8);
    let message: Record<string, unknown>;
    if (role === "user") {
      message = { role: "user", content, timestamp: Number(ts) * 1000 || Date.now() };
    } else if (role === "assistant") {
      message = {
        role: "assistant",
        content: [{ type: "text", text: content }],
        api: "imported",
        provider: "imported",
        model: toolName ?? "imported",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Number(ts) * 1000 || Date.now(),
      };
    } else if (role === "tool") {
      // Hermes stores tool outputs as `role='tool'`. We skip them for now:
      // they reference tool_call ids that don't exist in the imported
      // session, so including them would dangle. The user can see what
      // the agent actually said in the assistant message that follows.
      continue;
    } else {
      continue;
    }
    lines.push(
      JSON.stringify({
        type: "message",
        id: entryId,
        parentId: prevId,
        timestamp: new Date((Number(ts) || 0) * 1000).toISOString(),
        message,
      }),
    );
    prevId = entryId;
  }

  try {
    writeFileSync(outPath, lines.join("\n") + "\n", { mode: 0o600 });
    return outPath;
  } catch {
    return null;
  }
}

/**
 * Convert a Claude Code JSONL transcript to pi v3 JSONL format.
 * Claude format: lines with type "user" / "assistant" / "system" / etc.
 * pi format: header (type: "session") + message entries with id/parentId.
 */
function importClaudeSession(s: DetectedSession): string | null {
  if (!s.filePath || !existsSync(s.filePath)) return null;
  const content = readFileSync(s.filePath, "utf8");
  const lines = content.split("\n").filter((l) => l.trim());
  if (lines.length === 0) return null;

  const sessionDir = join(underDir(), "sessions");
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const now = new Date().toISOString().replace(/[:.]/g, "-");
  const fileName = `${now}_from-claude-${s.sessionId.slice(0, 8)}.jsonl`;
  const outPath = join(sessionDir, fileName);

  const outLines: string[] = [];
  // Header: version 3 with parentSession pointing back at the Claude id
  outLines.push(
    JSON.stringify({
      type: "session",
      version: 3,
      id: `imported-${s.sessionId.slice(0, 8)}-${Date.now().toString(16)}`,
      timestamp: new Date().toISOString(),
      cwd: s.cwd,
      parentSession: `claude:${s.sessionId}`,
    }),
  );

  let prevId: string | null = null;
  let entryCounter = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    // Only convert user/assistant messages (the actual conversation turns)
    const type = obj.type as string | undefined;
    if (type !== "user" && type !== "assistant") continue;

    const entryId = entryCounter.toString(16).padStart(8, "0");
    entryCounter++;

    let message: Record<string, unknown>;
    const msg = obj.message as Record<string, unknown> | undefined;
    const content = msg?.content;
    const ts = Number(obj.timestamp) || Date.now();

    if (type === "user") {
      // content can be string or array of blocks
      const textContent = typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((b: any) => (b as Record<string, unknown>).text || "").join("\n")
          : "";
      message = { role: "user", content: textContent, timestamp: ts };
    } else {
      // assistant
      const textContent = Array.isArray(content)
        ? content.map((b: any) => (b as Record<string, unknown>).text || (b as Record<string, unknown>).thinking || "").join("\n")
        : "";
      message = {
        role: "assistant",
        content: [{ type: "text", text: textContent }],
        api: "imported",
        provider: "imported",
        model: (msg?.model as string) || "imported",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: (msg?.stop_reason as string) || "stop",
        timestamp: ts,
      };
    }

    outLines.push(
      JSON.stringify({
        type: "message",
        id: entryId,
        parentId: prevId,
        timestamp: new Date(ts).toISOString(),
        message,
      }),
    );
    prevId = entryId;
  }

  try {
    writeFileSync(outPath, outLines.join("\n") + "\n", { mode: 0o600 });
    return outPath;
  } catch {
    return null;
  }
}
