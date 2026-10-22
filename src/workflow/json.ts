import type { TSchema } from "typebox";
import { Value } from "typebox/value";

/**
 * Getting structured data back out of a small local model.
 *
 * There is no `response_format` or forced tool call to lean on here — the SDK
 * exposes neither, and the endpoints under targets vary in what they honour
 * anyway. So the contract is prompt-side and the parsing has to absorb what
 * models actually do: fence the object, narrate before it, apologise after it,
 * or answer with a number where a string was asked for.
 *
 * The order matters. Extraction is deliberately generous and validation is
 * strict, because a wrong-but-parseable answer that silently satisfies a schema
 * is worse than a retry.
 */

/** The instruction block appended to a prompt when the caller wants JSON back. */
export function answerContract(schema: TSchema): string {
  return [
    "## Required answer format",
    "",
    "Do the work first. Then end your reply with ONE JSON object and nothing after it.",
    "No commentary following it, no explanation of the JSON, no second object.",
    "",
    "It must satisfy this JSON Schema:",
    "",
    "```json",
    JSON.stringify(schema, null, 2),
    "```",
    "",
    "Properties the schema does not mention are discarded, so do not invent extras.",
    "If the task cannot be completed, still answer in this shape and say why in the",
    "field that fits best — a missing answer is a failed agent, not a soft no.",
  ].join("\n");
}

/**
 * Balanced `{...}` / `[...]` spans in `text`, grouped by top-level span, each
 * group parent-first.
 *
 * REWRITTEN, and the old shape is worth recording. The previous scan `break`ed
 * the moment an opener never closed, on the theory that "every later opener is
 * inside this one" — which is only true when this one CLOSES. When it never
 * closes, the later spans are siblings, and one of them is the answer: a reply
 * that quoted `if (x) {` in a fenced snippet and then ended with the correct
 * object lost that object and was diagnosed "the reply contained no JSON object
 * at all". Worse, spans found BEFORE the stray opener were kept — so a model
 * that echoed the contract's example object had the EXAMPLE returned as its
 * answer, status ok, zero retries.
 *
 * The naive repairs are all wrong, each proven by execution during the audit:
 * `continue` instead of `break` is quadratic (4.4s at 8k spans); removing the
 * depth cap OOMs the process at nesting 10k; and a plain stack pass still
 * loses the answer once THREE openers go unclosed, because phantom openers
 * sit on the stack inflating every later span's apparent depth past the cap.
 *
 * So: depth is computed by containment among pairs that actually CLOSED. An
 * unclosed opener forms no pair and therefore cannot inflate anything. One
 * string-aware pass matches pairs (a closer pops the nearest opener, so closed
 * pairs form a properly nested family); a sort puts parents before children;
 * a sweep assigns containment depth and drops anything deeper than the budget.
 *
 * Known edge, accepted and documented: quotes are honoured only inside an open
 * bracket (outside, `"` is prose punctuation and ignored), so an ODD number of
 * double quotes in prose after an unmatched opener can still hide a later
 * answer inside a phantom string. That sub-case is strictly rarer than the
 * everything-after-the-brace loss it replaces, and the whole-reply parse plus
 * the retry contract both backstop it.
 */
function balancedSpans(text: string, depthBudget = 2): string[][] {
  const stack: number[] = [];
  const pairs: Array<[number, number]> = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (stack.length === 0) {
      // Between spans, a quote is just prose. Resetting here also contains the
      // damage of any unterminated string a previous span left behind.
      inString = false;
      escaped = false;
      if (c === "{" || c === "[") stack.push(i);
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{" || c === "[") stack.push(i);
    else if (c === "}" || c === "]") {
      const start = stack.pop();
      if (start !== undefined) pairs.push([start, i]);
    }
  }

  // Parents before children; children in source order.
  pairs.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const groups: string[][] = [];
  const enclosing: number[] = []; // end offsets of closed pairs containing the cursor
  for (const [start, end] of pairs) {
    while (enclosing.length && enclosing[enclosing.length - 1]! < start) enclosing.pop();
    const depth = enclosing.length;
    if (depth <= depthBudget) {
      if (depth === 0) groups.push([]);
      // A depth-1 span under a top-level pair the cap excluded cannot happen:
      // depth 0 is always included, so the last group exists here.
      groups[groups.length - 1]!.push(text.slice(start, end + 1));
    }
    enclosing.push(end);
  }
  return groups;
}

/**
 * Candidate JSON values found in `text`, best first.
 *
 * "Best" is last-in-the-output first: models reason toward an answer, so when
 * several objects parse, the final one is the answer and the earlier ones are
 * usually examples it talked through on the way.
 */
export function jsonCandidates(text: string): unknown[] {
  const seen = new Set<string>();
  const parse = (raw: string): { value: unknown } | null => {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return null;
    seen.add(trimmed);
    try {
      return { value: JSON.parse(trimmed) };
    } catch {
      return null; /* not JSON; the scanner is allowed to guess wrong */
    }
  };
  // A reply that is nothing but the object is unambiguous, so it wins outright.
  const whole = parse(text);
  // Groups are tried last-first (models reason TOWARD an answer, so the final
  // top-level object is the answer and earlier ones are worked examples), but
  // WITHIN a group the container comes before its fragments. The old flat
  // reverse put nested fragments ahead of the object containing them, and a
  // fragment that coerces to `{}` satisfies any object schema without
  // `required` — total data loss returned as a clean success (W5). Envelope
  // descent still works: a wrapper that fails the schema is followed
  // immediately by its children.
  const ordered: unknown[] = [];
  const groups = balancedSpans(text);
  for (let g = groups.length - 1; g >= 0 && ordered.length < 64; g--) {
    for (const span of groups[g]!) {
      const parsed = parse(span);
      if (parsed) ordered.push(parsed.value);
      if (ordered.length >= 64) break;
    }
  }
  return whole ? [whole.value, ...ordered] : ordered;
}

/**
 * Coerce a model's answer toward `schema` and drop what the schema never asked
 * for, walking the schema as plain JSON Schema.
 *
 * typebox ships `Value.Convert` and `Value.Clean` for this, and they are used
 * nowhere here on purpose: both key off typebox's own internal markers and
 * silently do *nothing* to a hand-written JSON Schema object. Scripts declare
 * their schemas as plain object literals — that is what lets them avoid an
 * import entirely — so relying on those would have degraded coercion to a no-op
 * for every workflow that ships with this tool, without a word of warning.
 */
export function coerceToSchema(schema: any, value: unknown): unknown {
  if (!schema || typeof schema !== "object") return value;
  const type = schema.type;

  if (type === "number" || type === "integer") {
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
      const n = Number(value);
      return type === "integer" && !Number.isInteger(n) ? value : n;
    }
    return value;
  }
  if (type === "boolean") {
    if (value === "true") return true;
    if (value === "false") return false;
    return value;
  }
  if (type === "string") {
    // A model asked for a string that answers with a bare number understood the
    // question; the quotes are a typing slip, not a wrong answer.
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    return value;
  }
  if (type === "array" && Array.isArray(value)) {
    return schema.items ? value.map((v) => coerceToSchema(schema.items, v)) : value;
  }
  if (type === "object" || schema.properties) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    // An object schema that enumerates nothing constrains nothing. Stripping to
    // the declared keys here would empty the answer completely — and `{}`
    // satisfies such a schema, so a total loss of data would be returned as a
    // clean success. A free-form object is passed through untouched.
    if (!schema.properties) return value;
    const props = schema.properties;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      // Undeclared keys are dropped, which is what the answer contract promises.
      if (key in props) out[key] = coerceToSchema(props[key], child);
    }
    return out;
  }
  // Known gap: `anyOf`/`oneOf`/`allOf`/`$ref` and union types like
  // `type: ["number","null"]` fall through uncoerced and unstripped, because
  // there is no single branch to coerce toward and guessing one would be how a
  // wrong answer gets massaged into passing. Value.Check still validates them
  // strictly, so such a schema costs a retry rather than admitting bad data.
  return value;
}

export interface ValidationOutcome {
  ok: boolean;
  value?: unknown;
  /** Human-readable schema violations, for the retry prompt. */
  errors: string[];
}

/**
 * First candidate that satisfies `schema`, coerced and stripped of extras.
 *
 * Convert before Check because a model that answers `"3"` for a number, or
 * `"true"` for a boolean, understood the task and merely typed it as prose;
 * failing that costs a whole retry to fix a character. Clean drops properties
 * the schema does not declare, which is the other thing they reliably do.
 */
export function validateAgainst(schema: TSchema, text: string): ValidationOutcome {
  const candidates = jsonCandidates(text);
  if (candidates.length === 0) {
    return { ok: false, errors: ["the reply contained no JSON object at all"] };
  }
  let firstErrors: string[] = [];
  // A candidate that coercion GUTTED — a non-empty object stripped to `{}`
  // because it shared no keys with the schema — is held back as a last resort.
  // `{}` satisfies any object schema without `required`, so accepting one
  // eagerly converts total data loss into a clean success; nothing in the
  // answer contract tells a script author that `required` is load-bearing.
  const gutted: unknown[] = [];
  for (const candidate of candidates) {
    const coerced = coerceToSchema(schema, candidate);
    const wasGutted =
      coerced !== null &&
      typeof coerced === "object" &&
      !Array.isArray(coerced) &&
      Object.keys(coerced as object).length === 0 &&
      candidate !== null &&
      typeof candidate === "object" &&
      !Array.isArray(candidate) &&
      Object.keys(candidate as object).length > 0;
    if (wasGutted) {
      gutted.push(coerced);
      continue;
    }
    if (Value.Check(schema, coerced)) return { ok: true, value: coerced, errors: [] };
    if (firstErrors.length === 0) {
      firstErrors = [...Value.Errors(schema, coerced)]
        .slice(0, 8)
        .map((e) => `${e.instancePath || "(root)"}: ${e.message}`);
    }
  }
  // Deliberate fallback, not a bug: if literally nothing else validated and a
  // gutted candidate does, the old behavior is preserved rather than turning a
  // previously-ok run into a failure — but it is now the LAST resort, so a real
  // answer anywhere in the reply always beats it.
  for (const g of gutted) {
    if (Value.Check(schema, g)) return { ok: true, value: g, errors: [] };
  }
  return { ok: false, errors: firstErrors.length ? firstErrors : ["the JSON did not match the schema"] };
}

/** Prompt appended on a retry, naming exactly what was wrong the first time. */
export function retryContract(schema: TSchema, errors: string[]): string {
  return [
    "Your previous answer did not satisfy the required format:",
    ...errors.map((e) => `  - ${e}`),
    "",
    "Answer again. Reply with ONE JSON object and nothing else — no prose, no fence.",
    "",
    "```json",
    JSON.stringify(schema, null, 2),
    "```",
  ].join("\n");
}
