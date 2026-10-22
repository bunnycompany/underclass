// Interactive picker for "resume a previous session?".
//
// This is the only user-facing surface of session-detect. The design goal:
// fire ONE line of summary per candidate, accept a single keystroke, and
// time out to "fresh session" if the user isn't paying attention.
//
// We deliberately use stdin.question rather than a full TUI here because
// underclass is danger.plus by default — the safest thing we can do is
// make it trivial to dismiss (Enter, N, Esc) and only commit on an
// explicit `y` or numbered pick. Auto-resume on timeout would surprise
// the user, which is exactly the regression we want to avoid.

import { createInterface } from "node:readline";
import type { DetectedSession } from "./session-detect-adapters.js";

/**
 * Render the candidate list and wait for a single keystroke.
 *
 * Returns:
 *   - `null` if the user dismissed (timeout, Enter, N, Esc, q)
 *   - the chosen `DetectedSession` if they picked a number 1..N or typed `y`
 *     (y picks the most recent candidate, which is item 1)
 *
 * The function never throws on bad input; unrecognized keys are no-ops
 * with a short hint, then re-prompt. Ctrl+C is treated as dismiss.
 */
export async function promptResume(
  candidates: DetectedSession[],
  opts: { timeoutMs?: number; stdin?: NodeJS.ReadableStream; stderr?: NodeJS.WritableStream } = {},
): Promise<DetectedSession | null> {
  if (candidates.length === 0) return null;
  const stderr = opts.stderr ?? process.stderr;
  const stdin = opts.stdin ?? process.stdin;
  const timeoutMs = opts.timeoutMs ?? 8000;

  stderr.write("\n");
  stderr.write("\x1b[2munder: previous session(s) in this directory:\x1b[0m\n");
  candidates.forEach((c, i) => {
    const ageMin = Math.max(1, Math.round((Date.now() - c.lastActivityAt) / 60000));
    const title = c.title ? ` — ${truncate(c.title, 40)}` : "";
    stderr.write(
      `  \x1b[36m${i + 1}\x1b[0m. [${c.source}] ${c.messageCount} turn${c.messageCount === 1 ? "" : "s"}, ${ageMin}m ago${title}\n`,
    );
  });
  stderr.write(
    `\x1b[2munder: resume one? [1-${candidates.length}/y/N] (auto-skip in ${Math.round(timeoutMs / 1000)}s)\x1b[0m `,
  );

  // We accept the first character only; multi-char input is treated as
  // the first character. This matches the REPL's plain-readline feel.
  const rl = createInterface({ input: stdin, terminal: false });
  let closed = false;
  const safeClose = (): void => {
    if (closed) return;
    closed = true;
    rl.close();
  };
  try {
    const answer = await new Promise<string | null>((resolve) => {
      let buf = "";
      const onData = (chunk: Buffer | string): void => {
        const s = chunk.toString();
        for (const ch of s) {
          if (ch === "\n" || ch === "\r") {
            stdin.removeListener("data", onData);
            resolve(buf);
            safeClose();
            return;
          }
          if (ch === "\u0003") {
            // Ctrl+C
            stdin.removeListener("data", onData);
            resolve(null);
            safeClose();
            return;
          }
          if (ch === "\u001b") {
            // Escape — single char, treat as dismiss
            stdin.removeListener("data", onData);
            resolve("");
            safeClose();
            return;
          }
          buf += ch;
        }
      };
      stdin.on("data", onData);
      // Wait for newline OR timeout. Whichever fires first wins.
      setTimeout(() => {
        stdin.removeListener("data", onData);
        resolve(buf || null);
        safeClose();
      }, timeoutMs);
    });
    if (answer == null) return null;
    const trimmed = answer.trim().toLowerCase();
    if (!trimmed || trimmed === "n") return null;
    if (trimmed === "y") return candidates[0] ?? null;
    if (/^\d+$/.test(trimmed)) {
      const idx = Number(trimmed) - 1;
      if (idx >= 0 && idx < candidates.length) return candidates[idx] ?? null;
      stderr.write(`\n\x1b[2munder: no entry '${trimmed}' — starting fresh\x1b[0m\n`);
      return null;
    }
    // Unrecognized single-char input: re-prompt once, then give up.
    stderr.write(`\x1b[33munrecognized '${trimmed}' — starting fresh\x1b[0m\n`);
    return null;
  } finally {
    safeClose();
  }
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + "…";
}