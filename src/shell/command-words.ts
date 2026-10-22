/** Parse literal shell words without performing expansion. Used only for
 * checks that can abstain on complex shell syntax, never to execute a shell. */
export function literalWords(command: string): string[] {
  const words: string[] = [];
  let word = "", quote = "", started = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) quote = "";
      else if (quote === '"' && /[$`\\]/.test(c)) throw new Error("unsupported expansion");
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; started = true; }
    else if (c === "\\" && i + 1 < command.length) { word += command[++i]; started = true; }
    else if (/\s/.test(c)) { if (started) words.push(word); word = ""; started = false; }
    else if (/[;|&<>$`*?{}()[\]~]/.test(c)) throw new Error("unsupported shell construct");
    else { word += c; started = true; }
  }
  if (quote) throw new Error("unclosed quote");
  if (started) words.push(word);
  return words;
}

/** Evidence-based checks for simple find conjunctions. Abstain on negation,
 * alternatives, shell composition, or unfamiliar arguments: this is deliberately
 * not a general semantic judge. Never infer a missing user constraint. */
export function constraintIssues(query: string, command: string): string[] {
  if (/\b(?:not|except|exclude|excluding|outside)\b/i.test(query)) return [];
  let words: string[];
  try { words = literalWords(command); } catch { return []; }
  if (!['find', '/usr/bin/find'].includes(words[0] ?? '') || words[1] !== '.') return [];
  const flags = new Map<string, string>();
  for (let i = 2; i < words.length; i++) {
    const flag = words[i]!;
    if (['-print', '-a', '-and'].includes(flag)) continue;
    if (!['-name', '-iname', '-path', '-ipath', '-type', '-mmin', '-mtime', '-size', '-maxdepth', '-mindepth'].includes(flag)) return [];
    const value = words[++i];
    if (!value || flags.has(flag)) return [];
    flags.set(flag, value);
  }
  const issues: string[] = [];
  const time = query.match(/\b(?:last|past|within|newer than|less than)\s+(?:the\s+)?(?:past\s+)?(\d+)\s*(minutes?|hours?|days?)\b/i);
  if (time) {
    const minutes = Number(time[1]) * (/hour/i.test(time[2]!) ? 60 : /day/i.test(time[2]!) ? 1440 : 1);
    for (const [flag, scale] of [['-mmin', 1], ['-mtime', 1440]] as const) {
      const value = flags.get(flag);
      if (value && /^[+-]?\d+$/.test(value) && (value[0] !== '-' || Math.abs(Number(value)) * scale !== minutes)) {
        issues.push(`Request specifies within ${minutes} minutes; ${flag} ${value} does not express that interval`);
      }
    }
  }
  const size = query.match(/\b(?:larger than|bigger than|greater than|over|exceeding)\s+(\d+)\s*(bytes?|KiB|kibibytes?|MiB|mebibytes?)\b/i);
  const value = flags.get('-size');
  const match = value?.match(/^([+-]?)(\d+)([ckMG])$/);
  if (size && match) {
    const bytes = Number(size[1]) * (/^k/i.test(size[2]!) ? 1024 : /^m/i.test(size[2]!) ? 1048576 : 1);
    const scale = ({ c: 1, k: 1024, M: 1048576, G: 1073741824 } as Record<string, number>)[match[3]!]!;
    if (match[1] !== '+' || Number(match[2]) * scale !== bytes) {
      issues.push(`Request specifies more than ${bytes} bytes; -size ${value} uses a different threshold`);
    }
  }
  return issues;
}
