/**
 * Provenance stamping for benchmark reports.
 *
 * Ported from dangerOS/danger/provenance.py (2026-08-20).
 * A report stamps itself with: git state, install identity, served model build,
 * tool descriptions (not just names), and scoring rules. Nothing phones home.
 */

import { execFileSync } from "node:child_process";
import { platform, arch } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readdirSync } from "node:fs";
import { underDir } from "./config.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = __dirname;
const VERSION = "0.0.1-alpha.2";

interface GitState {
  available: boolean;
  sha?: string;
  branch?: string;
  dirty?: boolean;
  dirtyFiles?: string[];
  why?: string;
}

interface InstallState {
  packageDir: string;
  dangerHome: string;
  modules: string[];
  uid?: number;
}

interface ServedModel {
  quantization?: string;
  arch?: string;
  max_context_length?: number;
  state?: string;
  loaded_context_length?: number;
  publisher?: string;
}

interface ModelDesc {
  provider: string;
  model?: string;
  endpoint?: string;
  maxTokens?: number;
  served?: ServedModel;
}

interface ProvenanceStamp {
  dangerVersion: string;
  git: any;
  install: any;
  python: string;
  platform: string;
  utc: string;
  argv: string[];
  model?: ModelDesc;
  tools?: Array<{ name: string; description: string }>;
  maxIters?: number;
  trials?: number;
  tasks?: string[];
  dispatchOverrides?: string[];
  [key: string]: any;
}

/**
 * Git state of the package tree (not cwd — the bench runs from wherever).
 */
export function gitState(path = PKG_DIR): any {
  function run(...args: string[]) {
    try {
      const result = execFileSync("git", ["-C", path, ...args], {
        encoding: "utf-8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { stdout: result.toString(), stderr: "", code: 0 };
    } catch (e: any) {
      return { stdout: "", stderr: e.stderr?.toString() ?? String(e), code: e.code ?? 1 };
    }
  }

  const head = run("rev-parse", "--short", "HEAD");
  if (head.code !== 0) {
    return { available: false, why: (head.stderr || "").slice(0, 120) };
  }

  // NUL framing preserves whitespace, newlines and non-ASCII filenames. A
  // rename/copy has a second path record (the source), without a status prefix.
  const status = run("status", "--porcelain=v1", "-z");
  const records = status.stdout.split("\0");
  const dirtyFiles: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    dirtyFiles.push(record.slice(3));
    if (/[RC]/.test(record.slice(0, 2))) i++;
  }
  const branch = run("rev-parse", "--abbrev-ref", "HEAD");

  return {
    available: true,
    sha: head.stdout.trim(),
    branch: branch.stdout.trim() || undefined,
    dirty: status.code === 0 && status.stdout.length > 0,
    dirtyFiles: status.code === 0 ? dirtyFiles.slice(0, 20) : [],
  };
}

/**
 * Which COPY of danger ran — not which device.
 *
 * A tablet/device can hold multiple installs (Termux, Debian chroot, etc.)
 * with the same commit SHA but different code. The install path + module list
 * is the honest identifier.
 */
export function installState(): any {
  const home = underDir();
  const modules = readdirSync(PKG_DIR)
    .filter((f) => f.endsWith(".ts") && !f.startsWith("test_"))
    .map((f) => f.slice(0, -3))
    .sort();

  return {
    packageDir: PKG_DIR,
    dangerHome: home,
    modules,
    uid: process.getuid?.(),
  };
}

/** Record the supplied route, never invent a provider's inference API. Query
 * strings/fragments are omitted in full because any parameter can be a token. */
function safeEndpoint(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.href;
  } catch { return undefined; }
}

const REDACTED = "[REDACTED]";
function sensitiveKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return /(?:apikey|apitoken|idtoken|accesstoken|refreshtoken|authtoken|bearertoken|clientsecret|password|passwd|authorization|credentials?|privatekey|accesskey|secretkey)$/.test(normalized) ||
    /^(?:token|secret|auth|headers?|cookies?)$/.test(normalized);
}

function safeArgv(args: string[]): string[] {
  let redactNext = false;
  return args.map((arg) => {
    if (redactNext) { redactNext = false; return REDACTED; }
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (arg.startsWith("-") && sensitiveKey(flag)) {
      if (equals >= 0) return `${flag}=${REDACTED}`;
      redactNext = true;
      return flag;
    }
    if (equals >= 0 && /^\s*https?:\/\//i.test(arg.slice(equals + 1))) {
      return `${flag}=${safeEndpoint(arg.slice(equals + 1)) ?? REDACTED}`;
    }
    return /^\s*https?:\/\//i.test(arg) ? safeEndpoint(arg) ?? REDACTED : arg;
  });
}

/** Copy JSON data without invoking arbitrary toJSON hooks. Extra report fields
 * remain useful, but credential keys and URL authentication never persist. */
function safeMetadata(value: unknown, seen = new Set<object>()): any {
  if (typeof value === "string") return /^\s*https?:\/\//i.test(value) ? safeEndpoint(value) ?? REDACTED : value;
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value !== "object") return undefined;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => safeMetadata(item, seen));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
      sensitiveKey(key) ? REDACTED : key === "argv" && Array.isArray(item) && item.every((arg) => typeof arg === "string")
        ? safeArgv(item) : safeMetadata(item, seen),
    ]));
  } finally { seen.delete(value); }
}

/**
 * What the server says it is actually serving under `name`.
 *
 * LM Studio's /api/v0/models reports quantization, arch, loaded context;
 * OpenAI-compatible /v1/models reports none of that.
 * Best-effort — returns null instead of raising.
 */
export async function servedModel(
  endpoint: string,
  name: string,
  timeout = 3000
): Promise<ServedModel | null> {
  const safe = safeEndpoint(endpoint);
  if (!safe) return null;
  const url = new URL(safe);
  url.pathname = url.pathname.replace(/\/v1(?:\/.*)?$/, "").replace(/\/+$/, "") + "/api/v0/models";
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url.href, { signal: controller.signal });
    if (!res.ok) return null;
    const data = await res.json() as any;
    if (!Array.isArray(data?.data)) return null;
    for (const m of data.data) {
      if (m?.id === name) {
        const got: ServedModel = {};
        for (const k of ["quantization", "arch", "state", "publisher"] as const)
          if (typeof m[k] === "string") got[k] = m[k];
        for (const k of ["max_context_length", "loaded_context_length"] as const)
          if (typeof m[k] === "number" && Number.isFinite(m[k]) && m[k] >= 0) got[k] = m[k];
        return Object.keys(got).length ? got : null;
      }
    }
    return null;
  } catch {
    return null;
  } finally { clearTimeout(id); }
}

/**
 * Default endpoint — one source shared with `under` CLI.
 * Prevents two harnesses defaulting to different boxes (how half of
 * BENCHMARKS.md came from 8-bit and half from 4-bit under same name).
 */
export function defaultEndpoint(env = "DANGER_BASE_URL"): string {
  if (process.env[env]) return process.env[env]!;
  return "http://localhost:1234/v1";
}

/**
 * Banner for a script run: which server, and which build of each model.
 */
export async function endpointLines(baseUrl: string, names: string[]): Promise<string[]> {
  const out = [`endpoint ${safeEndpoint(baseUrl) ?? REDACTED}`];
  for (const n of names) {
    const s = await servedModel(baseUrl, n);
    const bits = ["quantization", "arch", "state"]
      .map((k) => (s as any)?.[k])
      .filter(Boolean)
      .join(" ");
    out.push(`${n.padEnd(24)} ${bits || "(server does not report a build)"}`);
  }
  return out;
}

interface StampOptions {
  client?: {
    describe?: () => { provider: string; model?: string; endpoint?: string; maxTokens?: number };
  };
  toolSpecs?: Array<{ name: string; description: string }>;
  probe?: boolean;
  maxIters?: number;
  trials?: number;
  tasks?: string[];
  dispatchOverrides?: string[];
  [key: string]: any;
}

/**
 * Provenance block for a benchmark report.
 *
 * `client` is asked to describe itself — the client knows its own endpoint
 * and token cap, and duplicating that here is how the two drift apart.
 * A client without `describe` is recorded by class name rather than skipped,
 * because "who answered" is never allowed to be blank.
 */
export async function stamp(opts: StampOptions): Promise<any> {
  let desc: ModelDesc | null = null;
  if (opts.client === undefined) {
    desc = null;
  } else if (opts.client.describe) {
    const raw = opts.client.describe();
    // Construct a fresh allowlisted record: no credentials, arbitrary extras,
    // custom serialization hooks, or mutation of the client's own description.
    desc = { provider: typeof raw?.provider === "string" ? raw.provider : "UnknownClient" };
    if (typeof raw?.model === "string") desc.model = raw.model;
    const endpoint = safeEndpoint(raw?.endpoint);
    if (endpoint) desc.endpoint = endpoint;
    if (typeof raw?.maxTokens === "number" && Number.isFinite(raw.maxTokens) && raw.maxTokens >= 0) desc.maxTokens = raw.maxTokens;
    if (opts.probe !== false && desc.provider === "local") {
      const served = await servedModel(desc.endpoint ?? "", desc.model ?? "");
      if (served) desc.served = served;
    }
  } else {
    desc = { provider: opts.client.constructor?.name ?? "UnknownClient" };
  }

  const out: any = {
    dangerVersion: VERSION,
    git: gitState(),
    install: installState(),
    python: process.version,
    platform: `${platform()} ${arch()}`,
    utc: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    argv: safeArgv(process.argv.slice(2)),
    model: desc ?? undefined,
  };

  if (opts.toolSpecs) {
    out.tools = opts.toolSpecs.map((s) => ({
      name: s.name,
      description: s.description,
    }));
  }

  if (opts.maxIters !== undefined) out.maxIters = opts.maxIters;
  if (opts.trials !== undefined) out.trials = opts.trials;
  if (opts.tasks) out.tasks = opts.tasks;
  if (opts.dispatchOverrides) out.dispatchOverrides = opts.dispatchOverrides;

  // Extra report data must not override the sanitized built-in fields.
  for (const [k, v] of Object.entries(opts)) {
    if (![
      "client",
      "toolSpecs",
      "probe",
      "maxIters",
      "trials",
      "tasks",
      "dispatchOverrides",
    ].includes(k) && !Object.hasOwn(out, k) && !["__proto__", "constructor", "prototype"].includes(k)) {
      out[k] = v;
    }
  }

  return safeMetadata(out);
}

/**
 * Ensure the whole stamp is JSON-serializable (written straight to report file).
 */
export function stringifyStamp(stamp: any): string {
  return JSON.stringify(safeMetadata(stamp), null, 2);
}
