import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";

let rgExecutable: string | null | undefined;
const require = createRequire(import.meta.url);
const PRUNE = ["node_modules", ".git", "dist", "build", ".next", "vendor", "target", "__pycache__"];

export function resetSearchBinaryCacheForTests(): void { rgExecutable = undefined; }
export function findRipgrep(): string | null {
  if (rgExecutable !== undefined) return rgExecutable;
  try { execFileSync("rg", ["--version"], { stdio: "ignore", timeout: 1500 }); return (rgExecutable = "rg"); }
  catch { /* use the package-provided platform binary below */ }
  try {
    const bundled = require("@vscode/ripgrep").rgPath as string;
    if (bundled && existsSync(bundled)) return (rgExecutable = bundled);
  } catch { /* optional dependency could not be installed on this platform */ }
  return (rgExecutable = null);
}
export function rgExists(): boolean { return findRipgrep() !== null; }

export interface SearchResult { output: string; error: string | null; degraded: boolean }

export function listSearchFiles(cwd: string, glob?: string, binary = findRipgrep() ?? "grep"): SearchResult {
  if (binary !== "grep") {
    try {
      return { output: execFileSync(binary, ["--files", ...(glob ? ["--glob", glob] : [])], { cwd, encoding: "utf8", maxBuffer: 10 * 1024 * 1024, timeout: 8000 }), error: null, degraded: false };
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string };
      return { output: err.stdout ?? "", error: err.status === 1 ? null : (err.stderr ?? "rg failed").trim(), degraded: false };
    }
  }
  try {
    const files = execFileSync("find", [".", "-type", "f", ...PRUNE.flatMap((d) => ["-not", "-path", `./${d}/*`])], { cwd, encoding: "utf8", maxBuffer: 10 * 1024 * 1024, timeout: 5000 });
    return { output: files.split("\n").filter(Boolean).filter((f) => !glob || globMatches(f.replace(/^\.\//, ""), glob)).join("\n"), error: null, degraded: true };
  } catch (e) {
    const err = e as { stderr?: string };
    return { output: "", error: (err.stderr ?? "find fallback failed").trim(), degraded: true };
  }
}

export function searchLines(pattern: string, cwd: string, glob?: string, binary = findRipgrep() ?? "grep"): SearchResult {
  if (binary !== "grep") {
    const args = ["-n", "--no-heading", "-e", pattern, ...(glob ? ["--glob", glob] : []), "."];
    try {
      return { output: execFileSync(binary, args, { cwd, encoding: "utf8", maxBuffer: 10 * 1024 * 1024, timeout: 8000 }), error: null, degraded: false };
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string };
      return { output: err.stdout ?? "", error: err.status === 1 ? null : (err.stderr ?? "rg failed").trim(), degraded: false };
    }
  }

  // POSIX grep has no glob filters, so constrain its file operands explicitly.
  // Resolve candidate files with find, then apply the caller's filename glob in JS.
  try {
    const files = execFileSync("find", [".", "-type", "f", ...PRUNE.flatMap((d) => ["-not", "-path", `./${d}/*`])], {
      cwd, encoding: "utf8", maxBuffer: 10 * 1024 * 1024, timeout: 5000,
    }).split("\n").filter(Boolean);
    const selected = glob ? files.filter((file) => globMatches(file.replace(/^\.\//, ""), glob)) : files;
    if (!selected.length) return { output: "", error: null, degraded: true };
    // Symbol lookup uses alternation/groups, as does rg's default regex mode.
    // Basic grep regex silently treats those operators as literal characters.
    const args = ["-E", "-H", "-n", "-e", pattern, "--", ...selected];
    try {
      const output = execFileSync("grep", args, { cwd, encoding: "utf8", maxBuffer: 10 * 1024 * 1024, timeout: 8000 });
      return { output, error: null, degraded: true };
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string };
      return { output: err.stdout ?? "", error: err.status === 1 ? null : (err.stderr ?? "grep fallback failed").trim(), degraded: true };
    }
  } catch (e) {
    const err = e as { stderr?: string };
    return { output: "", error: (err.stderr ?? "search fallback failed").trim(), degraded: true };
  }
}

function isTestSourcePath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  const inTestDir = /(?:^|\/)(?:tests?|specs?|__tests__)(?:\/|$)/i.test(normalized);
  const extension = /\.(?:py|pyi|js|jsx|mjs|cjs|ts|tsx|mts|cts|go|rs|rb|java|kt|kts|swift|c|cc|cpp|cxx|h|hpp)$/i.test(base);
  if (!extension) return false;
  return inTestDir ||
    /^test[^/]*\.(?:py|pyi)$/i.test(base) ||
    /_(?:test|spec)\.(?:py|pyi|go|rb)$/i.test(base) ||
    /\.(?:test|spec)\.[^.]+$/i.test(base) ||
    /(?:^test[^/]*|Test|Tests)\.(?:java|kt|kts)$/i.test(base) ||
    /(?:^|[^a-z])test[^/]*\.(?:c|cc|cpp|cxx)$/i.test(base);
}

/** Find exact-symbol references only in conventionally named test source files. */
export function searchTestLines(symbol: string, cwd: string, binary = findRipgrep() ?? "grep"): SearchResult {
  const listed = listSearchFiles(cwd, undefined, binary);
  if (listed.error) return listed;
  const files = listed.output.split("\n").filter((path) => path && isTestSourcePath(path));
  if (!files.length) return { output: "", error: null, degraded: listed.degraded };
  const chunks: string[] = [];
  let outputLength = 0;
  const chunkSize = 200;
  for (let i = 0; i < files.length; i += chunkSize) {
    const paths = files.slice(i, i + chunkSize);
    const args = binary === "grep"
      ? ["-H", "-n", "-F", "-e", symbol, "--", ...paths]
      : ["-n", "--no-heading", "--fixed-strings", "-e", symbol, "--", ...paths];
    try {
      const output = execFileSync(binary, args, { cwd, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 8000 });
      chunks.push(output);
      outputLength += output.length;
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string };
      if (err.stdout) {
        chunks.push(err.stdout);
        outputLength += err.stdout.length;
      }
      if (err.status !== 1 && err.status !== 0) {
        return { output: chunks.join(""), error: (err.stderr ?? `${binary} test search failed`).trim(), degraded: listed.degraded };
      }
    }
    if (outputLength >= 4 * 1024 * 1024) break;
  }
  return { output: chunks.join(""), error: null, degraded: listed.degraded };
}

function globMatches(path: string, glob: string): boolean {
  // The common rg globs used by agents: '*.py', '**/*.py', 'src/**/*.ts', and exact paths.
  let re = "^";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") { i++; re += "(?:.*/)?"; }
        else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
  }
  return new RegExp(`${re}$`).test(path);
}
