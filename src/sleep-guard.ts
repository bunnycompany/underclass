/**
 * Keeping the Mac awake for an unattended `fan-out`/`workflow` run.
 *
 * Two genuinely different problems, easy to conflate:
 *
 * 1. IDLE sleep (walked away, nobody touched the trackpad). `caffeinate -i`
 *    blocks this. Zero downside — it does not touch display or system sleep
 *    on battery, so it never keeps the screen lit or drains power beyond
 *    what the run itself uses. Safe to hold unconditionally.
 * 2. LID-CLOSE sleep. On battery (and on AC without an external display in
 *    clamshell mode), closing the lid is a harder sleep trigger that
 *    `caffeinate`'s assertions do NOT override — this was verified against
 *    real measurements while investigating a related phone-daemon feature
 *    (docs/android/01-transport-and-daemon.md §4.6, §1.5): the only
 *    `PreventUserIdleSystemSleep` assertion on a real machine was powerd's
 *    own, tied to the display being on, and no caffeinate-class assertion
 *    changes that. Overriding it for real needs `pmset disablesleep`, a
 *    system-wide, sudo-gated setting — and it carries a real thermal risk:
 *    a laptop that stays fully awake inside a closed, poorly-ventilated bag
 *    can overheat. That is why this is offered, never applied silently, and
 *    always reset when the run ends.
 */
import { spawn, spawnSync } from "node:child_process";

export type Logger = (line: string) => void;

/**
 * Hold an idle-sleep assertion for the lifetime of THIS process (tracked by
 * pid, not a child) — caffeinate exits on its own the moment this process
 * does, so there is nothing to clean up. macOS only; a missing/failing
 * caffeinate must never abort the run it is trying to protect.
 */
export function holdIdleSleep(log: Logger): void {
  if (process.platform !== "darwin") return;
  try {
    const child = spawn("caffeinate", ["-i", "-w", String(process.pid)], {
      stdio: "ignore",
      detached: true,
    });
    child.unref();
    child.on("error", () => {
      /* caffeinate missing or unspawnable — the run proceeds unprotected, not aborted */
    });
    log("holding an idle-sleep assertion for this run (caffeinate -i) — won't survive a closed lid, only inactivity");
  } catch {
    /* best effort */
  }
}

export interface LidCloseGuardOptions {
  /** Skip the interactive question and just do it (or don't) — for non-TTY / scripted invocations. */
  mode: "ask" | "force-on" | "off";
  isTTY: boolean;
  log: Logger;
  ask: (question: string) => Promise<string>;
  /** Injectable for tests; defaults to spawning real `sudo pmset`. */
  runPmset?: (disable: boolean) => Promise<{ ok: boolean; message?: string }>;
  /**
   * Synchronous variant of {@link runPmset}, used only from the SIGINT/SIGTERM
   * backstop where the process is about to die and async work cannot complete
   * in time. Injectable for tests; defaults to `spawnSync` of the same `sudo pmset`
   * command. The two seams stay separate so the async path can keep its
   * promise shape (and its tests) unchanged.
   */
  runPmsetSync?: (disable: boolean) => { ok: boolean; message?: string };
  /** Injectable for tests; defaults to the real `process.platform`. */
  platform?: string;
}

const THERMAL_WARNING =
  "This disables sleep-on-lid-close SYSTEM-WIDE until the run ends (or you reset it yourself with " +
  "`sudo pmset -a disablesleep 0`). A laptop that stays awake inside a closed bag with poor airflow " +
  "can overheat — only use this somewhere the lid can vent, or on a stand.";

function defaultRunPmset(disable: boolean): Promise<{ ok: boolean; message?: string }> {
  return new Promise((resolve) => {
    const child = spawn("sudo", ["pmset", "-a", "disablesleep", disable ? "1" : "0"], { stdio: "inherit" });
    child.on("error", (err) => resolve({ ok: false, message: err.message }));
    child.on("exit", (code) => resolve({ ok: code === 0, message: code === 0 ? undefined : `pmset exited ${code}` }));
  });
}

function defaultRunPmsetSync(disable: boolean): { ok: boolean; message?: string } {
  // sync only because we are about to die — stdio must be 'inherit' so the
  // user's sudo prompt can complete; any swallowed sudo prompt is the same
  // bug as a swallowed async one, just on a tighter deadline.
  const r = spawnSync("sudo", ["pmset", "-a", "disablesleep", disable ? "1" : "0"], { stdio: "inherit" });
  if (r.error) return { ok: false, message: r.error.message };
  if (r.status !== 0) return { ok: false, message: `pmset exited ${r.status}` };
  return { ok: true };
}

/**
 * Decide whether to prompt/apply the lid-close override, separated from the
 * actual OS calls so the branching is unit-testable without a real machine.
 */
export function decideLidCloseAction(opts: {
  mode: "ask" | "force-on" | "off";
  isTTY: boolean;
  platform: string;
}): "skip-platform" | "skip-off" | "skip-noninteractive" | "ask" | "apply" {
  if (opts.platform !== "darwin") return "skip-platform";
  if (opts.mode === "off") return "skip-off";
  if (opts.mode === "force-on") return "apply";
  // mode === "ask"
  if (!opts.isTTY) return "skip-noninteractive";
  return "ask";
}

/**
 * Offer (or apply) the lid-close override. Returns a cleanup function —
 * call it when the run ends (success, failure, or abort) to reset the
 * system-wide setting. Also registers the same cleanup on process exit,
 * SIGINT, and SIGTERM as a backstop for a crash or Ctrl+C, so a declined
 * or skipped guard never leaves the setting changed.
 *
 * The signal backstop is best-effort, not guaranteed: Node only delivers
 * signals to registered listeners, and a synchronous pmset reset has to
 * finish inside the handler before the process is reaped. SIGINT/SIGTERM
 * handlers re-raise with default disposition so they do NOT swallow the
 * signal — runner.ts does the same for its child-group teardown, and the
 * two compose by registration order: sleep-guard registers first (during
 * setup, before any children are spawned), so on Ctrl+C it runs first,
 * resets pmset, then runner's handlers run and the process exits. If a
 * third party registers handlers later, those run after the reset.
 */
export async function offerLidCloseGuard(opts: LidCloseGuardOptions): Promise<() => Promise<void>> {
  const noop = async () => {};
  const action = decideLidCloseAction({ mode: opts.mode, isTTY: opts.isTTY, platform: opts.platform ?? process.platform });

  if (action === "skip-platform" || action === "skip-off") return noop;
  if (action === "skip-noninteractive") {
    opts.log(
      "closed-lid protection needs a terminal to ask for sudo — pass --keep-awake to apply it non-interactively",
    );
    return noop;
  }

  if (action === "ask") {
    opts.log(THERMAL_WARNING);
    const answer = (await opts.ask("Disable sleep-on-lid-close for this run? [y/N] ")).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") return noop;
  } else {
    // force-on: still name the risk, just don't block on an answer.
    opts.log(THERMAL_WARNING);
  }

  const runPmset = opts.runPmset ?? defaultRunPmset;
  const runPmsetSync = opts.runPmsetSync ?? defaultRunPmsetSync;
  const result = await runPmset(true);
  if (!result.ok) {
    opts.log(`could not disable lid-close sleep (${result.message ?? "unknown error"}) — continuing without it`);
    return noop;
  }
  opts.log("lid-close sleep disabled for this run — will reset automatically when it ends");

  let resetDone = false;
  const reset = async () => {
    if (resetDone) return;
    resetDone = true;
    const r = await runPmset(false);
    if (!r.ok) opts.log(`could not reset lid-close sleep automatically — run \`sudo pmset -a disablesleep 0\` yourself`);
  };
  // Synchronous variant for signal handlers — the async path above cannot
  // complete before the process dies. The flag is shared so an explicit
  // reset() followed by a signal still does the work exactly once.
  const syncReset = () => {
    if (resetDone) return;
    resetDone = true;
    const r = runPmsetSync(false);
    if (!r.ok) opts.log(`could not reset lid-close sleep automatically — run \`sudo pmset -a disablesleep 0\` yourself`);
  };
  // Backstop for a crash/normal exit: 'exit' is emitted by Node on natural
  // termination (return from main, process.exit) but NOT on signal death,
  // so this only covers part of the failure surface. The async reset is
  // best-effort here too — Node will not wait for it.
  process.on("exit", () => {
    void reset();
  });
  // Backstop for Ctrl+C / SIGTERM / SIGHUP. Node does NOT emit 'exit' when a
  // process dies to a signal, and runner.ts's signal handlers re-raise with
  // default disposition after tearing down child groups — so without these,
  // a Ctrl+C during a run with the lid-close override applied would leave
  // `sudo pmset -a disablesleep 1` set system-wide, silently, forever. That
  // is a real thermal hazard (a lid-closed MacBook that can never sleep), so
  // we register best-effort handlers that run the reset synchronously and
  // then re-raise the signal so the process exits as it would have.
  //
  // Composition with runner.ts: Node invokes listeners for a given signal
  // in registration order. sleep-guard registers here (during setup, before
  // any children are spawned and thus before runner.ts lazily installs its
  // handlers in trackGroup), so on Ctrl+C the typical order is:
  //   1. sleep-guard runs syncReset, removes itself, re-raises SIGINT
  //   2. runner kills child groups, removes itself, re-raises SIGINT
  //   3. next delivery: no listeners remain, default disposition fires (exit 130)
  // Both layers MUST remove themselves before re-raising — otherwise the
  // re-raised signal re-enters the still-registered listener and the default
  // disposition never gets a chance to run (verified empirically; Node
  // suppresses the default action while any listener is registered for the
  // signal). Removing only ourselves (not `removeAllListeners`) preserves
  // runner's listener so its child-group teardown still fires on this same
  // delivery. Re-raising — rather than calling process.exit directly — lets
  // any later-registered listeners (e.g. a future telemetry shutdown) also
  // observe the signal before the process dies.
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as NodeJS.Signals[]) {
    const handler = () => {
      // Capture the listener reference for removal BEFORE the reset runs,
      // so a reset that throws or recurses cannot strand this listener
      // registered.
      process.removeListener(sig, handler);
      syncReset();
      process.kill(process.pid, sig);
    };
    process.on(sig, handler);
  }
  return reset;
}
