import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { listSearchFiles, searchLines, searchTestLines, rgExists } from "./search-runner.js";
import { symbolIndex } from "./symbol-index.js";
import { definitionPreviews } from "./definition-preview.js";

/**
 * Run ripgrep with an argument array (never a shell string — query/glob are
 * model- and repo-content-controlled) against the working directory.
 * Returns { output, error }: error is set for real rg failures (e.g. invalid
 * regex), not for "no matches" (rg exit 1 with empty output).
 */
/** Whether ripgrep is reachable. Cached: this is asked on every search. */
function hasRipgrep(): boolean {
  return rgExists();
}

/**
 * Parse ripgrep output into structured results.
 */
function parseRgOutput(
  output: string,
  maxResults: number = 50,
): Array<{ file: string; line: number; text: string }> {
  const results: Array<{ file: string; line: number; text: string }> = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    // ripgrep default format: file:line:text
    const match = line.match(/^([^:]+):(\d+):(.*)/);
    if (match) {
      results.push({
        file: match[1]!,
        line: parseInt(match[2]!, 10),
        text: match[3]!.slice(0, 100), // truncate long lines
      });
      if (results.length >= maxResults) break;
    }
  }
  return results;
}

export function parseSearchOutput(output: string, maxResults = 50): Array<{ file: string; line: number; text: string }> {
  const seen = new Set<string>();
  return parseRgOutput(output, Number.MAX_SAFE_INTEGER).filter((row) => {
    const key = `${row.file}:${row.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, maxResults);
}

export const repoSearchTool = defineTool({
  name: "repo_search",
  label: "Repository Search",
  description:
    "Search the repository for files, functions, classes, or any pattern. " +
    "Useful for discovering all files that need to be modified or all implementations of an interface. " +
    "For a named class/function, use type 'definition' with its exact symbol (batch as 'Foo|Bar', without a 'class' prefix, and set limit). " +
    "Definitions include bounded line-numbered source previews; leading Python docstrings may be elided. Previews are not complete bodies. " +
    "Use type 'tests' with one exact symbol to find references in existing, conventionally named test files and discover valid test paths. " +
    "Avoid broad searches when an exact symbol is available. Type 'calls' finds all call sites.",
  promptSnippet: "repo_search: exact symbol definitions, test references, call sites, files, patterns",
  parameters: Type.Object({
    query: Type.String({
      description: "Search term or regex pattern (ripgrep format)",
    }),
    type: Type.Optional(
      Type.Enum(
        ["files", "definition", "calls", "tests", "pattern"],
        {
          description:
            "Search type: 'files' lists matching filenames, 'definition' finds function/class defs, 'calls' finds call sites, 'tests' searches exact symbol references in test files, 'pattern' searches any line",
        },
      ),
    ),
    glob: Type.Optional(
      Type.String({
        description: "Glob filter (e.g., '*.py' or 'src/**/*.ts')",
      }),
    ),
    limit: Type.Optional(
      Type.Number({
        description: "Max results to return (default 50)",
      }),
    ),
  }),
  execute: async (_toolCallId, params) => {
    // A missing or blank query used to become a search for the EMPTY STRING,
    // which ripgrep happily matches against every line — so a model that
    // fumbled the argument name (`pattern:` instead of `query:`, or a typo) got
    // 50 arbitrary lines of unrelated files returned as "Found 50 matches" and
    // reasoned about them as if they were hits. Confidently wrong beats no
    // answer for exactly one party, and it is not the user. Observed live:
    // {pattern:"findMe"} -> 50 matches from CLAUDE.md and SECURITY.md.
    if (typeof params.query !== "string" || params.query.trim() === "") {
      throw new Error(
        `repo_search needs a non-empty "query". Received: ${JSON.stringify(params.query)}.\n` +
        `  Call it like: {"query":"functionName","type":"definition"}\n` +
        `  Valid type values: files | definition | calls | tests | pattern (default pattern).\n` +
        `  Nothing was searched — this is a bad call, not an empty result.`,
      );
    }
    const type = params.type || "pattern";
    const limit = Math.min(params.limit || 50, 200);

    let results: Array<{ file: string; line: number; text: string }> = [];
    let rgError: string | null = null;
    const cwd = process.cwd();

    try {
      if (type === "files") {
        // List files, then filter names by the query in JS (case-insensitive)
        const { output, error } = listSearchFiles(cwd, params.glob);
        rgError = error;
        const q = params.query.toLowerCase();
        results = output
          .split("\n")
          .filter((f) => f.trim() && f.toLowerCase().includes(q))
          .slice(0, limit)
          .map((f) => ({ file: f, line: 0, text: "" }));
      } else if (type === "definition") {
        results = (await symbolIndex.findDefinitions(params.query, cwd, params.glob)).slice(0, limit);
      } else if (type === "calls") {
        results = (await symbolIndex.findCallSites(params.query, cwd, params.glob)).slice(0, limit);
      } else if (type === "tests") {
        const searched = searchTestLines(params.query, cwd);
        rgError = searched.error;
        results = parseSearchOutput(searched.output, limit);
      } else {
        // Plain pattern search
        const searched = searchLines(params.query, cwd, params.glob);
        rgError = searched.error;
        results = parseSearchOutput(searched.output, limit);
      }
    } catch (err) {
      rgError = err instanceof Error ? err.message : String(err);
      results = [];
    }

    // A search that could not RUN is not a search that found nothing. When
    // ripgrep is simply absent — the common case on a fresh Mac, and the one
    // the installer warns about — say so and say how to fix it, because
    // "ripgrep failed" leaves both the model and the user with nowhere to go.
    const degraded = !hasRipgrep();
    const rgMissing = /ENOENT|not found|spawn rg/i.test(rgError ?? "");
    const previews = !rgError && type === "definition" ? await definitionPreviews(results, cwd) : new Map();
    const summary = rgError
      ? rgMissing
        ? `repo_search could not start ripgrep. The system command and package-provided binary were unavailable.\n` +
          `  Install ripgrep (brew install ripgrep) or reinstall underclass with optional dependencies; grep/find fallback is available.`
        : `Search failed: ${rgError}`
      : results.length === 0
        ? `No matches found for "${params.query}" (type: ${type})`
        : `Found ${results.length} match${results.length === 1 ? "" : "es"}${
            degraded ? " (grep fallback — ripgrep not installed, so results ignore .gitignore and may be slower)" : ""
          }:\n${results
            .map((r) => {
              const location = r.line ? `${r.file}:${r.line} — ${r.text}` : r.file;
              const preview = previews.get(`${r.file}:${r.line}`);
              if (!preview) return location;
              return `${location}\n  [bounded source preview${preview.docstringOmitted ? "; leading docstring omitted" : ""}]\n` +
                preview.lines.map((row: { line: number; text: string }) => `  ${row.line}: ${row.text}`).join("\n");
            })
            .join("\n")}`;

    if (rgError) throw new Error(summary);
    return {
      content: [{ type: "text" as const, text: summary }],
      details: { results, count: results.length },
    };
  },
});
