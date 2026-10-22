import { searchLines } from "./search-runner.js";

/**
 * Lightweight symbol index built via ripgrep.
 * Caches results per working directory (with a short TTL — the agent edits
 * files mid-session, so stale-forever caching returned wrong results).
 *
 * All rg invocations use execFileSync with an argument array: user-controlled
 * values (symbol, glob) are never interpolated into a shell string. A confirmed
 * command injection via the glob parameter existed in the execSync version.
 */
const CACHE_TTL_MS = 30_000;

/** Escape regex metacharacters so a symbol name is matched literally. */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripGroup(s: string): string {
  const value = s.trim();
  const close: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  return close[value[0]] === value.at(-1) && value.length > 1 ? value.slice(1, -1).trim() : value;
}

export class SymbolIndex {
  private cache = new Map<string, { at: number; symbols: SymbolLocation[] }>();

  constructor(private readonly search: typeof searchLines = searchLines) {}

  private searchOutput(pattern: string, cwd: string, glob?: string): string {
    const result = this.search(pattern, cwd, glob);
    if (result.error) throw new Error(result.error);
    return result.output;
  }

  private parseSymbols(output: string): SymbolLocation[] {
    const symbols: SymbolLocation[] = [];
    const seen = new Set<string>();
    for (const line of output.split("\n")) {
      if (!line.trim()) continue;
      const match = line.match(/^([^:]+):(\d+):(.*)/);
      if (match) {
        const key = `${match[1]}:${match[2]}`;
        if (seen.has(key)) continue;
        seen.add(key);
        symbols.push({
          file: match[1]!,
          line: parseInt(match[2]!, 10),
          text: match[3]!.slice(0, 120),
        });
      }
    }
    return symbols;
  }

  private cached(key: string): SymbolLocation[] | null {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.symbols;
    if (hit) this.cache.delete(key);
    return null;
  }

  /** Find all definitions of a symbol (function, class, const, type…). */
  async findDefinitions(symbol: string, cwd: string, glob?: string): Promise<SymbolLocation[]> {
    const cacheKey = `defs:${cwd}:${symbol}:${glob || "*"}`;
    const hit = this.cached(cacheKey);
    if (hit) return hit;

    // repo_search advertises `|`-separated exact names for batched definition
    // lookups. Escape each name independently: escaping the whole query makes
    // the pipe literal, so the documented multi-symbol call always misses.
    // Models commonly include the declaration keyword or group the alternation
    // as `class (Foo|Bar)`; normalize those wrappers before literal matching.
    const batch = stripGroup(symbol.trim().replace(
      /^(?:class|def|function|interface|struct|enum|type|const|let|var)\s+\((.*)\)$/s,
      "$1",
    ));
    const names = [...new Set(batch.split("|").map((name) => stripGroup(name.trim()
      .replace(/^(?:class|def|function|interface|struct|enum|type|const|let|var)\s+/, "")
      )).filter(Boolean))];

    let output = "";
    if (names.length) {
      // Three repository scans for the whole batch, not three scans per name.
      // A capturing group works in both ripgrep and grep -E; each alternative
      // remains escaped literally and no value passes through a shell.
      const sym = `(${names.map(escapeRe).join("|")})`;
      const patterns = [
        `^\\s*(export\\s+)?(default\\s+)?(async\\s+)?(function|def|class|interface|struct|enum|type)\\s+${sym}\\b`,
        `^\\s*(export\\s+)?(const|let|var)\\s+${sym}\\s*[:=]`,
        `^\\s*${sym}\\s*[:=]\\s*(async\\s+)?(function|class|\\(|=>|\\{)`,
      ];
      for (const pattern of patterns) output += this.searchOutput(pattern, cwd, glob);
    }

    const symbols = this.parseSymbols(output);
    this.cache.set(cacheKey, { at: Date.now(), symbols });
    return symbols;
  }

  /** Find all call sites of a symbol (references, excluding definition lines). */
  async findCallSites(symbol: string, cwd: string, glob?: string): Promise<SymbolLocation[]> {
    const cacheKey = `calls:${cwd}:${symbol}:${glob || "*"}`;
    const hit = this.cached(cacheKey);
    if (hit) return hit;

    const sym = escapeRe(symbol);
    const pattern = `\\b${sym}\\s*\\(|\\b${sym}\\s*\\.|\\b${sym}\\s*[,\\)\\]]`;
    const output = this.searchOutput(pattern, cwd, glob);

    const allLines = this.parseSymbols(output);
    const definitions = new Set(
      (await this.findDefinitions(symbol, cwd, glob)).map((s) => `${s.file}:${s.line}`),
    );
    const callSites = allLines.filter((s) => !definitions.has(`${s.file}:${s.line}`));
    this.cache.set(cacheKey, { at: Date.now(), symbols: callSites });
    return callSites;
  }

  /** Clear all cached results for a directory. */
  invalidate(cwd: string) {
    for (const key of this.cache.keys()) {
      if (key.includes(`:${cwd}:`)) this.cache.delete(key);
    }
  }
}

export interface SymbolLocation {
  file: string;
  line: number;
  text: string;
}

export const symbolIndex = new SymbolIndex();
