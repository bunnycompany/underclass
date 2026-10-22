import { readdir } from "node:fs/promises";
import { basename, relative, resolve, sep } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

const IGNORED_DIRS = new Set([
  ".git", ".hg", ".svn", "node_modules", ".venv", "venv", "vendor",
  "dist", "build", "target", "__pycache__",
]);
const MAX_VISITED_ENTRIES = 12_000;
const MAX_DEPTH = 14;
const MAX_SUGGESTIONS = 5;
const MAX_SIBLINGS = MAX_SUGGESTIONS * 2;

/** Bound each benchmark read response; callers can request later offsets. */
export function withDefaultReadLimit<T extends ToolDefinition<any, any>>(tool: T, maxLines: number): T {
  if (!Number.isSafeInteger(maxLines) || maxLines < 1) throw new RangeError("maxLines must be a positive integer");
  const execute = tool.execute.bind(tool);
  return {
    ...tool,
    description: `${tool.description} Each read returns at most ${maxLines} lines in this run, even when a larger limit is requested; use offset to inspect later spans.`,
    promptGuidelines: [...(tool.promptGuidelines ?? []), `Each read returns at most ${maxLines} lines. To inspect more, request another offset.`],
    execute: (toolCallId, params, signal, onUpdate, ctx) => {
      const input = params as Record<string, unknown> & { limit?: number };
      return execute(toolCallId, {
        ...input,
        limit: input.limit === undefined ? maxLines : Math.min(input.limit, maxLines),
      }, signal, onUpdate, ctx);
    },
  } as T;
}

function formatRelative(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

async function probeTrailingDirectories(root: string, requested: string): Promise<{ matches: string[]; siblings: string[] } | null> {
  const parts = requested.replace(/\\/g, "/").split("/").filter(Boolean).slice(0, -1);
  const wanted = basename(requested).toLowerCase();
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;

  for (let length = Math.min(3, parts.length); length >= 1; length--) {
    const candidate = resolve(root, ...parts.slice(-length));
    if (!candidate.startsWith(rootPrefix)) continue;
    let entries;
    try {
      entries = await readdir(candidate, { withFileTypes: true });
    } catch {
      continue;
    }
    const matches = entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase() === wanted)
      .map((entry) => formatRelative(root, resolve(candidate, entry.name)));
    const siblings = entries
      .filter((entry) => entry.isFile() || entry.isDirectory())
      .map((entry) => formatRelative(root, resolve(candidate, entry.name)))
      .sort()
      .slice(0, MAX_SIBLINGS);
    return { matches: matches.sort().slice(0, MAX_SUGGESTIONS), siblings };
  }
  return null;
}

async function findPaths(root: string, requested: string): Promise<{ matches: string[]; siblings: string[] }> {
  const nearby = await probeTrailingDirectories(root, requested);
  if (nearby) return nearby;

  const wanted = basename(requested);
  const requestedDirs = requested.replace(/\\/g, "/").split("/").filter(Boolean).slice(0, -1);
  const suffixes = Array.from({ length: Math.min(3, requestedDirs.length) }, (_, i) =>
    requestedDirs.slice(-(i + 1)).map((part) => part.toLowerCase()),
  ).reverse();
  const matches: string[] = [];
  let bestSuffix = 0;
  let matchingDirs: string[] = [];
  const pending: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  let visited = 0;

  while (pending.length && visited < MAX_VISITED_ENTRIES && matches.length < MAX_SUGGESTIONS) {
    const current = pending.pop()!;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++visited > MAX_VISITED_ENTRIES) break;
      const path = resolve(current.dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === wanted.toLowerCase()) {
        matches.push(formatRelative(root, path));
        if (matches.length >= MAX_SUGGESTIONS) break;
      } else if (entry.isDirectory() && current.depth < MAX_DEPTH && !IGNORED_DIRS.has(entry.name)) {
        pending.push({ dir: path, depth: current.depth + 1 });
        const pathParts = relative(root, path).split(sep).filter(Boolean).map((part) => part.toLowerCase());
        for (const suffix of suffixes) {
          if (suffix.length < bestSuffix) continue;
          if (suffix.every((part, i) => pathParts[pathParts.length - suffix.length + i] === part)) {
            if (suffix.length > bestSuffix) {
              bestSuffix = suffix.length;
              matchingDirs = [];
            }
            if (matchingDirs.length < 3) matchingDirs.push(path);
            break;
          }
        }
      }
    }
  }
  let siblings: string[] = [];
  if (!matches.length && bestSuffix) {
    for (const dir of matchingDirs) {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      siblings.push(...entries
        .filter((entry) => entry.isFile() || entry.isDirectory())
        .map((entry) => formatRelative(root, resolve(dir, entry.name))));
      if (siblings.length >= MAX_SIBLINGS) break;
    }
  }
  return { matches: matches.sort(), siblings: siblings.sort().slice(0, MAX_SIBLINGS) };
}

/** Add bounded, checkout-aware recovery guidance to missing-file read errors. */
export function withReadPathRecovery<T extends ToolDefinition<any, any>>(tool: T, cwd: string): T {
  const originalExecute = tool.execute as (...args: any[]) => Promise<any>;
  (tool as any).execute = async (...args: any[]) => {
    // Pi's schema validation permits extra properties. A typo such as offset》
    // would otherwise silently read the beginning again and look successful.
    const properties = tool.parameters?.properties;
    const input = args[1];
    if (properties && input && typeof input === "object") {
      const unknown = Object.keys(input).filter((key) => !Object.hasOwn(properties, key));
      if (unknown.length) {
        const names = unknown.slice(0, 5).map((key) => JSON.stringify(key.slice(0, 80))).join(", ");
        throw new Error(`Unknown read argument(s): ${names}. Allowed arguments: ${Object.keys(properties).join(", ")}. Retry with the exact names; no file was read.`);
      }
    }
    try {
      return await originalExecute(...args);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err?.code !== "ENOENT") throw error;

      const root = resolve(cwd);
      const requested = String((args[1] as { path?: unknown } | undefined)?.path ?? "");
      const found = requested ? await findPaths(root, requested) : { matches: [], siblings: [] };
      const recovery = found.matches.length
        ? `Matching repository-relative path(s):\n${found.matches.map((path) => `  ${path}`).join("\n")}\nRetry using one of these paths.`
        : found.siblings.length
          ? `The requested filename was not found. Nearby files in the matching repository directory are:\n${found.siblings.map((path) => `  ${path}`).join("\n")}\nChoose the relevant discovered path, or search its contents before retrying.`
          : `No matching basename or directory was found in the checkout. Use an available ls/find/repo_search tool, or shell "pwd" and "rg --files", then retry with a discovered repository-relative path.`;
      // The SDK derives toolResult.isError from thrown exceptions, not from
      // an isError property returned by execute. Keep recovery guidance in
      // the exception so failed reads cannot masquerade as verified source.
      throw new Error(
        `File not found: ${requested}\nWorking directory: ${root}\nRead paths are resolved from this directory; do not guess an absolute checkout path.\n${recovery}`,
        { cause: error },
      );
    }
  };
  return tool;
}
