import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import type { SymbolLocation } from "./symbol-index.js";

const MAX_FILE_BYTES = 262_144;
const MAX_FILES = 8;
const MAX_DEFINITIONS = 20;
const MAX_PREVIEW_CHARS = 12_000;
const MAX_SCAN_LINES = 256;
const PREVIEW_LINES = 6;

export interface DefinitionPreview {
  lines: Array<{ line: number; text: string }>;
  docstringOmitted: boolean;
}

function indentation(line: string): number {
  return (line.match(/^\s*/)?.[0] ?? "").replace(/\t/g, "        ").length;
}

function closingQuote(line: string, quote: string, from: number): number {
  for (let at = line.indexOf(quote, from); at >= 0; at = line.indexOf(quote, at + 1)) {
    let slashes = 0;
    for (let n = at - 1; n >= 0 && line[n] === "\\"; n--) slashes++;
    if (slashes % 2 === 0) return at;
  }
  return -1;
}

/** A preview, not an AST or a complete body. Only elide a standalone leading
 * Python docstring whose closing delimiter is verified within a bounded scan.
 * Other strings, inline statements and ambiguous/multiline headers stay raw. */
export function previewDefinition(lines: string[], line: number, python: boolean): DefinitionPreview {
  const start = line - 1;
  if (start < 0 || start >= lines.length) return { lines: [], docstringOmitted: false };
  const scoped = python && /^\s*(?:async\s+)?(?:def|class)\s+.*:\s*(?:#.*)?$/.test(lines[start]);
  const indent = indentation(lines[start]);
  const end = Math.min(lines.length, start + MAX_SCAN_LINES);
  let docStart = -1, docEnd = -1;
  if (scoped) {
    let first = start + 1;
    while (first < end && (!lines[first].trim() || lines[first].trimStart().startsWith("#"))) first++;
    if (first < end && indentation(lines[first]) > indent) {
      const opening = lines[first].match(/^\s*[rRuU]?("""|''')/);
      if (opening) {
        const quote = opening[1];
        for (let n = first; n < end; n++) {
          const at = closingQuote(lines[n], quote, n === first ? opening[0].length : 0);
          if (at < 0) continue;
          const after = lines[n].slice(at + quote.length).trim();
          if (!after || after.startsWith("#")) { docStart = first; docEnd = n; }
          break;
        }
      }
    }
  }
  const preview: DefinitionPreview = { lines: [], docstringOmitted: docEnd >= 0 };
  for (let n = start + 1; n < end && preview.lines.length < PREVIEW_LINES; n++) {
    if (n >= docStart && n <= docEnd) continue;
    const text = lines[n];
    if (!text.trim()) continue;
    if (scoped && indentation(text) <= indent) {
      if (text.trimStart().startsWith("#")) continue;
      break;
    }
    preview.lines.push({ line: n + 1, text: text.length <= 400 ? text : `${text.slice(0, 400)} … [line truncated]` });
  }
  return preview;
}

/** Fresh source reads per search, no subprocess/parser dependency. Bounds apply
 * to total files/bytes/output; a missing or unsafe auxiliary preview cannot
 * turn a valid symbol location into a failed search. */
export async function definitionPreviews(results: SymbolLocation[], cwd: string): Promise<Map<string, DefinitionPreview>> {
  const previews = new Map<string, DefinitionPreview>();
  const files = new Map<string, string[] | null>();
  let root: string;
  try { root = await realpath(cwd); } catch { return previews; }
  let characters = 0;
  for (const result of results.slice(0, MAX_DEFINITIONS)) {
    if (!files.has(result.file)) {
      if (files.size >= MAX_FILES) continue;
      let source: string[] | null = null;
      try {
        const path = await realpath(resolve(root, result.file));
        if (!path.startsWith(root.endsWith(sep) ? root : root + sep)) continue;
        const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
        try {
          if ((await handle.stat()).isFile()) {
            const buffer = Buffer.alloc(MAX_FILE_BYTES);
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
            source = buffer.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
            // A byte cap must not manufacture a complete final source line.
            if (bytesRead === MAX_FILE_BYTES) source.pop();
          }
        } finally { await handle.close(); }
      } catch { /* source may disappear after the definition search */ }
      files.set(result.file, source);
    }
    const source = files.get(result.file);
    if (!source) continue;
    // A cached declaration may have shifted during an edit. Never pair it with
    // unrelated current source; let the caller read/search again instead.
    if (source[result.line - 1]?.slice(0, 120) !== result.text) continue;
    const preview = previewDefinition(source, result.line, extname(result.file) === ".py");
    const size = JSON.stringify(preview).length;
    if (characters + size > MAX_PREVIEW_CHARS) break;
    characters += size;
    if (preview.lines.length) previews.set(`${result.file}:${result.line}`, preview);
  }
  return previews;
}
