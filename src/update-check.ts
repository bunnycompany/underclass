/**
 * A cached, non-blocking "is a newer alpha out" check — not an auto-updater.
 *
 * Why this exists: this alpha ships fixes fast (three real security bugs
 * found and fixed in one review pass the same night this was written), and
 * an install with no update signal at all just stays broken until someone
 * happens to remember to check npm. Auto-updating itself was deliberately
 * ruled out for something this young — replacing a running agent's own
 * binary out from under it, unprompted, is a worse failure mode than a
 * stale install. This only ever prints a one-line notice.
 *
 * Every invocation reads whatever was cached from the LAST check (fast,
 * local, no network) and prints a notice if it's stale. Refreshing the
 * cache for NEXT time is fired off in the background and never awaited, so
 * this never adds latency to the current run — worst case, today's notice
 * is a day old.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { underDir, UNDER_VERSION } from "./config.js";

const CHECK_INTERVAL_MS = 20 * 60 * 60 * 1000; // under a day, so a daily user sees it promptly
const REGISTRY_TIMEOUT_MS = 3_000;

interface UpdateCache {
  checkedAt: number;
  latestAlpha?: string;
}

function cachePath(): string {
  return join(underDir(), "update-check.json");
}

function readCache(): UpdateCache | null {
  try {
    return JSON.parse(readFileSync(cachePath(), "utf8"));
  } catch {
    return null;
  }
}

function writeCache(c: UpdateCache): void {
  try {
    writeFileSync(cachePath(), JSON.stringify(c), { mode: 0o644 });
  } catch {
    /* best effort — a failed write just means we check again next time */
  }
}

/** Real semver-ish compare for our own "X.Y.Z-alpha.N" shape specifically. */
function isNewer(candidate: string, current: string): boolean {
  const parse = (v: string) => {
    const m = /^(\d+)\.(\d+)\.(\d+)-alpha\.(\d+)$/.exec(v);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] : null;
  };
  const a = parse(candidate);
  const b = parse(current);
  if (!a || !b) return false; // an unexpected version shape: say nothing rather than guess
  for (let i = 0; i < 4; i++) {
    if (a[i]! !== b[i]!) return a[i]! > b[i]!;
  }
  return false;
}

async function refreshCache(): Promise<void> {
  // Live-caught: a non-2xx (e.g. 404 before this package is published, or a
  // registry hiccup) used to `return` without writing anything at all — the
  // cache's `checkedAt` never advanced, so every single invocation retried
  // the fetch instead of backing off for CHECK_INTERVAL_MS like a real
  // negative result should. checkedAt always gets stamped now; only
  // `latestAlpha` is conditional on an actual successful response.
  try {
    const res = await fetch("https://registry.npmjs.org/-/package/underclass/dist-tags", {
      signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
    });
    if (!res.ok) {
      writeCache({ checkedAt: Date.now() });
      return;
    }
    const tags = (await res.json()) as Record<string, string>;
    writeCache({ checkedAt: Date.now(), latestAlpha: tags.alpha });
  } catch {
    // Offline, registry unreachable, whatever — just try again next time.
    writeCache({ checkedAt: Date.now() });
  }
}

/**
 * Prints a one-line notice if the LAST check found something newer, then —
 * regardless — kicks off (without awaiting) a fresh check if the cache is
 * stale or missing, for next time.
 */
export function checkForUpdate(): void {
  if (process.env.UNDER_NO_UPDATE_CHECK) return;
  const cache = readCache();
  if (cache?.latestAlpha && isNewer(cache.latestAlpha, UNDER_VERSION)) {
    process.stderr.write(
      `\x1b[2munder: v${cache.latestAlpha} is out (you have v${UNDER_VERSION}) — ` +
        `npm install -g underclass@alpha to update. Silence with UNDER_NO_UPDATE_CHECK=1.\x1b[0m\n`,
    );
  }
  const stale = !cache || Date.now() - cache.checkedAt > CHECK_INTERVAL_MS;
  if (stale) void refreshCache();
}
