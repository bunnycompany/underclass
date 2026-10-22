import { stripVTControlCharacters } from "node:util";

/** Provider payloads are diagnostics, not terminal markup. Keep them bounded. */
export function errorDetail(error: string): string {
  return stripVTControlCharacters(error).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\bBearer\s+[^\s"\\]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[\w-]+/g, "[redacted]")
    .replace(/((?:api[_-]?key|access_token|authorization)["']?\s*[:=]\s*["']?)[^\s"',}&\\]+/gi, "$1[redacted]")
    .slice(0, 8192);
}

/** Explain the failure, not the routing funnel / nested raw JSON body. */
export function summarizeProviderError(error: string): string {
  const clean = errorDetail(error);
  const status = clean.match(/^\s*(\d{3})\s*:/)?.[1];
  const suffix = status ? ` (${status})` : "";
  if (/Gate Free Endpoints by Agentic Harness|only available on agentic harnesses/i.test(clean))
    return `restricted to approved agent apps${suffix}`;
  if (status === "401") return "authentication rejected (401)";
  if (status === "403") return "access denied (403)";
  if (status === "429") return `rate or quota limit${suffix}`;
  if (status && Number(status) >= 500) return `provider unavailable${suffix}`;
  if (/timed? out|timeout/i.test(clean)) return "request timed out";
  if (/without finish_reason|empty response/i.test(clean)) return "incomplete or empty response";
  if (/connection error|fetch failed|ECONNREFUSED|ENOTFOUND/i.test(clean)) return "connection failed";
  // Unknown structured errors are kept in /errors; never flatten a huge JSON
  // response (which may include echoed requests) into the conversation.
  if (/^\s*(?:\d{3}:\s*)?[{[]/.test(clean)) return `request failed${suffix}`;
  return clean.replace(/\s+/g, " ").trim().slice(0, 160) || "request failed";
}
