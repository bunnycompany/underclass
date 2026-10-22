/**
 * Layered connection diagnosis for model endpoints.
 *
 * Why this exists: when a turn dies mid-run, pi-ai's normalized error message
 * is the openai SDK's generic "Connection error." — the SDK puts the real
 * reason in `.cause`, and normalization reads only `message`/`status`/`body`,
 * so the cause chain (DNS? TCP? TLS? HTTP?) is discarded before it ever reaches
 * `session.agent.state.errorMessage`. The user is left with a string that reads
 * "the network is down" when the actual causes observed in session traces were:
 * an NXDOMAIN on a configured gateway, connect-time refusals during provider
 * incidents, and 429s from the same path.
 *
 * Rather than trying to recover the discarded cause, this module re-derives it:
 * it walks the same layers a real request walks — URL → DNS → TCP → TLS →
 * HTTPS GET /models — against the endpoint the run was actually using, and
 * reports the first layer that breaks, with the fix that applies there. Every
 * layer has its own timeout so a dead run diagnoses in seconds, not minutes.
 *
 * Also available as `under diagnose [url...]` for desk use; the runtime hook in
 * index.ts calls the same machinery on the failure path only.
 */
import * as dns from "node:dns";
import * as net from "node:net";
import * as tls from "node:tls";

export type LayerName = "url" | "dns" | "tcp" | "tls" | "http";

export interface LayerResult {
  layer: LayerName;
  ok: boolean;
  /** Wall-clock cost of this probe. */
  ms: number;
  /** What happened, plain language. */
  detail?: string;
  /** errno-style code (ENOTFOUND, ECONNREFUSED, UND_ERR_CONNECT_TIMEOUT, …). */
  code?: string;
}

export interface Diagnosis {
  url: string;
  host: string;
  port?: number;
  /** True only if the HTTP layer answered (any status counts — auth failures are reachable endpoints). */
  reachable: boolean;
  /** null when every layer passed. */
  failingLayer: LayerName | null;
  layers: LayerResult[];
  verdict: string;
  hint?: string;
}

export interface DiagnoseOptions {
  apiKey?: string;
}

/** Per-layer budgets. Sum worst-case ~11s; only ever paid after a failure. */
const DNS_TIMEOUT_MS = 3_000;
const TCP_TIMEOUT_MS = 3_000;
const TLS_TIMEOUT_MS = 5_000;
const HTTP_TIMEOUT_MS = 5_000;

/**
 * Is this agent-state error message a network-level failure whose cause chain
 * was already discarded? Deliberately narrow: HTTP-status errors ("429: …",
 * "401 …") carry their meaning in the message itself and must NOT route here —
 * diagnosing them wastes seconds and implies the network is at fault when the
 * endpoint answered fine.
 */
export function isConnectionErrorMessage(msg?: string | null): boolean {
  if (!msg) return false;
  return /connection error|request timed out|fetch failed|^terminated$|other side closed|socket hang up|network error|econn(reset|refused|aborted)|epipe|ehostunreach|enetunreach|etimedout|enotfound|eai_again|und_err_/i.test(
    msg,
  );
}

function proxyNote(host: string): string | undefined {
  const px =
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy ??
    process.env.ALL_PROXY ??
    process.env.all_proxy;
  // Node's global fetch ignores proxy env vars unless a ProxyAgent dispatcher
  // is explicitly configured — so when curl works through a proxy and under
  // does not, THIS divergence is usually why. Loopback targets bypass proxies
  // anyway, so the note would mislead there.
  const loopback = /^(localhost|127\.|\[?::1)/i.test(host);
  if (px && !loopback) {
    return `HTTPS_PROXY/HTTP_PROXY is set (${px}) but Node's fetch ignores it without a dispatcher — curl may reach this host when under cannot.`;
  }
  return undefined;
}

function macLocalNetworkHint(host: string): string | undefined {
  // Same failure config.ts's preflight diagnoses: node→LAN connects fail with
  // EHOSTUNREACH when the terminal/Node binary lacks Local Network permission,
  // while curl from the same shell succeeds. Loopback is exempt.
  const loopback = /^(localhost|127\.|\[?::1)/i.test(host);
  if (loopback) return undefined;
  return (
    `${host} is on the local network. If curl reaches it but under cannot, macOS is blocking\n` +
    `  this binary: System Settings → Privacy & Security → Local Network → enable your terminal\n` +
    `  (or the Node binary).`
  );
}

function errCode(err: unknown): string {
  const c = (err as { code?: unknown })?.code;
  if (typeof c === "string") return c;
  const cause = (err as { cause?: { code?: unknown } })?.cause;
  if (cause && typeof cause.code === "string") return cause.code;
  return err instanceof Error ? err.message.split("\n")[0]! : String(err);
}

async function timedProbe<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<{ result?: T; error?: unknown; ms: number }> {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const result = await fn(controller.signal);
    return { result, ms: Date.now() - start };
  } catch (error) {
    return { error, ms: Date.now() - start };
  } finally {
    clearTimeout(timer);
  }
}

function parseTarget(baseUrl: string): { host: string; port: number; tls: boolean } | { error: string } {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return { error: `not a usable URL: ${baseUrl}` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { error: `unsupported protocol ${url.protocol} — endpoints are http: or https:` };
  }
  if (!url.hostname) return { error: "URL has no hostname" };
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  return { host: url.hostname, port, tls: url.protocol === "https:" };
}

/** DNS layer: literal IPs skip; mDNS names get their own explanation. */
async function probeDns(host: string): Promise<LayerResult> {
  const start = Date.now();
  if (net.isIP(host)) {
    return { layer: "dns", ok: true, ms: 0, detail: `${host} is a literal address — DNS skipped` };
  }
  const t = await timedProbe(DNS_TIMEOUT_MS, async () => {
    const lookup = dns.promises.lookup;
    return lookup(host, { all: true });
  });
  if (!t.error) {
    const addrs = t.result!;
    return {
      layer: "dns",
      ok: true,
      ms: t.ms,
      detail: `${addrs.length} address(es): ${addrs.map((a) => a.address).slice(0, 3).join(", ")}`,
    };
  }
  const code = errCode(t.error);
  return { layer: "dns", ok: false, ms: t.ms, code };
}

function tcpConnect(address: string, port: number, signal: AbortSignal): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: address, port });
    const onAbort = () => {
      socket.destroy();
      reject(new Error("timeout"));
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => {
      signal.removeEventListener("abort", onAbort);
      resolve(socket);
    });
    socket.once("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      reject(err);
    });
  });
}

async function probeTcp(host: string, port: number): Promise<LayerResult> {
  const start = Date.now();
  let addresses: string[] = net.isIP(host) ? [host] : [];
  if (!addresses.length) {
    try {
      addresses = (await dns.promises.lookup(host, { all: true })).map((a) => a.address);
    } catch {
      // DNS was reported by its own layer in a full diagnosis; standalone TCP
      // still needs somewhere to aim, so fall back to letting net.connect do
      // its own resolution rather than reporting nothing.
      addresses = [host];
    }
  }
  const errors: Array<{ addr: string; code: string }> = [];
  for (const addr of addresses) {
    const t = await timedProbe(TCP_TIMEOUT_MS, (signal) => tcpConnect(addr, port, signal));
    if (!t.error) {
      t.result!.destroy();
      return {
        layer: "tcp",
        ok: true,
        ms: Date.now() - start,
        detail:
          `connected to ${addr}:${port}` +
          (errors.length ? ` (${errors.map((e) => `${e.addr}: ${e.code}`).join("; ")} did not answer)` : ""),
      };
    }
    errors.push({ addr, code: errCode(t.error) });
  }
  return {
    layer: "tcp",
    ok: false,
    ms: Date.now() - start,
    code: errors[0]?.code ?? "ECONNREFUSED",
    detail: errors.map((e) => `${e.addr}:${port} ${e.code}`).join("; "),
  };
}

interface TlsOutcome {
  ok: boolean;
  code?: string;
  detail?: string;
  protocol?: string;
}

function tlsHandshake(host: string, port: number, verify: boolean, signal: AbortSignal): Promise<TlsOutcome> {
  return new Promise((resolve) => {
    const socket = tls.connect(
      {
        host,
        port,
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized: verify,
      },
      () => {
        const protocol = socket.getProtocol() ?? undefined;
        socket.destroy();
        resolve({ ok: true, protocol });
      },
    );
    const onAbort = () => {
      socket.destroy();
      resolve({ ok: false, code: "TIMEOUT" });
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once("error", (err: NodeJS.ErrnoException) => {
      signal.removeEventListener("abort", onAbort);
      resolve({ ok: false, code: err.code ?? err.message });
    });
  });
}

async function probeTls(host: string, port: number): Promise<LayerResult> {
  const start = Date.now();
  // Attempt 1 verifies like undici's fetch does. A cert failure then gets one
  // unverified retry to separate "TLS broken entirely" from "TLS works but the
  // certificate is not trusted" — fetch fails on both, but the fixes differ.
  const strict = await timedProbe(TLS_TIMEOUT_MS, (signal) => tlsHandshake(host, port, true, signal));
  const outcome: TlsOutcome = strict.result ?? { ok: false, code: errCode(strict.error) };
  if (outcome.ok) {
    return { layer: "tls", ok: true, ms: Date.now() - start, detail: outcome.protocol ?? "handshake ok" };
  }
  const lenient = await timedProbe(TLS_TIMEOUT_MS, (signal) => tlsHandshake(host, port, false, signal));
  if (lenient.result?.ok) {
    return {
      layer: "tls",
      ok: false,
      ms: Date.now() - start,
      code: outcome.code,
      detail: `handshake succeeds only WITHOUT certificate verification (${outcome.code})`,
    };
  }
  return { layer: "tls", ok: false, ms: Date.now() - start, code: outcome.code ?? errCode(lenient.error) };
}

async function probeHttp(baseUrl: string, apiKey?: string): Promise<LayerResult> {
  const start = Date.now();
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/models`, {
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    const body = res.ok || res.status === 401 || res.status === 403 ? "" : (await res.text()).slice(0, 200);
    return {
      layer: "http",
      ok: true,
      ms: Date.now() - start,
      detail: `GET /models → HTTP ${res.status}${body ? `: ${body.replace(/\n/g, " ")}` : ""}`,
    };
  } catch (err) {
    return { layer: "http", ok: false, ms: Date.now() - start, code: errCode(err) };
  }
}

function verdictFor(d: Omit<Diagnosis, "verdict" | "hint">): { verdict: string; hint?: string } {
  const failed = d.layers.find((l) => !l.ok);
  if (!failed) {
    const httpDetail = d.layers.find((l) => l.layer === "http")?.detail ?? "";
    return { verdict: `endpoint reachable — ${httpDetail || "HTTP answered"}` };
  }
  const code = failed.code ?? "";
  switch (failed.layer) {
    case "url":
      return { verdict: `cannot diagnose: ${failed.detail}`, hint: "Pass a base URL like https://host/v1" };
    case "dns": {
      if (code === "ENOTFOUND") {
        return {
          verdict: `DNS: "${d.host}" does not exist`,
          hint:
            `The hostname has no record (checked just now, not cached from the failed run).\n` +
            `  Check --base-url for a typo, or whether the provider moved/renamed this subdomain.\n` +
            `  Compare: dig +short ${d.host}   vs   curl -sS -o /dev/null -w "%{http_code}" ${d.url}`,
        };
      }
      if (code === "EAI_AGAIN") {
        return {
          verdict: `DNS: resolver did not answer for "${d.host}"`,
          hint: "Offline, or the resolver is down/hanging (VPN?). Retry once online.",
        };
      }
      return { verdict: `DNS lookup failed for "${d.host}" (${code})` };
    }
    case "tcp": {
      const port = d.port !== undefined ? `:${d.port}` : "";
      if (code === "ECONNREFUSED") {
        return {
          verdict: `nothing listening on ${d.host}${port}`,
          hint: "Start the server (LM Studio/Ollama window), or correct the port in --base-url.",
        };
      }
      if (code === "EHOSTUNREACH" || code === "ENETUNREACH") {
        return { verdict: `no route to ${d.host}`, hint: macLocalNetworkHint(d.host) };
      }
      if (/timeout/i.test(code)) {
        return { verdict: `connection to ${d.host} timed out`, hint: "Firewall, VPN, or wrong network." };
      }
      return { verdict: `TCP connect failed (${code})` };
    }
    case "tls": {
      if (code === "TIMEOUT") {
        return {
          verdict: "TLS handshake never completed",
          hint: "A middlebox/firewall may be intercepting this host; try again from another network.",
        };
      }
      if (/CERT|ALTNAME|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(code)) {
        return {
          verdict: `certificate rejected: ${code}`,
          hint:
            "Node validates certificates on every request (curl -k hides this).\n" +
            "  Fix the endpoint's certificate, or use http:// for a trusted-local server.",
        };
      }
      return { verdict: `TLS handshake failed (${code})` };
    }
    case "http": {
      const pn = proxyNote(d.host);
      return {
        verdict: `request failed after connect (${code})`,
        ...(pn ? { hint: pn } : {}),
      };
    }
    default:
      return { verdict: `failed at ${failed.layer}` };
  }
}

/** Probe one endpoint layer by layer, stopping at the first break. */
export async function diagnoseEndpoint(baseUrl: string, opts: DiagnoseOptions = {}): Promise<Diagnosis> {
  const parsed = parseTarget(baseUrl);
  const layers: LayerResult[] = [];

  if ("error" in parsed) {
    layers.push({ layer: "url", ok: false, ms: 0, detail: parsed.error });
    const base = { url: baseUrl, host: baseUrl, reachable: false, failingLayer: "url" as LayerName, layers };
    return { ...base, ...verdictFor(base) };
  }

  const { host, port, tls: wantTls } = parsed;

  const dnsRes = await probeDns(host);
  layers.push(dnsRes);
  if (!dnsRes.ok) {
    const base = { url: baseUrl, host, port, reachable: false, failingLayer: "dns" as LayerName, layers };
    return { ...base, ...verdictFor(base) };
  }

  const tcpRes = await probeTcp(host, port);
  layers.push(tcpRes);
  if (!tcpRes.ok) {
    const base = { url: baseUrl, host, port, reachable: false, failingLayer: "tcp" as LayerName, layers };
    return { ...base, ...verdictFor(base) };
  }

  if (wantTls) {
    const tlsRes = await probeTls(host, port);
    layers.push(tlsRes);
    if (!tlsRes.ok) {
      const base = { url: baseUrl, host, port, reachable: false, failingLayer: "tls" as LayerName, layers };
      return { ...base, ...verdictFor(base) };
    }
  }

  const httpRes = await probeHttp(baseUrl, opts.apiKey);
  layers.push(httpRes);
  if (!httpRes.ok) {
    const base = { url: baseUrl, host, port, reachable: false, failingLayer: "http" as LayerName, layers };
    const out = { ...base, ...verdictFor(base) };
    const pn = proxyNote(host);
    if (pn && !out.hint) out.hint = pn;
    return out;
  }

  const base = { url: baseUrl, host, port, reachable: true, failingLayer: null, layers };
  return { ...base, ...verdictFor(base) };
}

const LAYER_PAD = 4;
const ICON = { ok: "\x1b[32m✓\x1b[0m", bad: "\x1b[31m✗\x1b[0m", dim: "\x1b[2m·\x1b[0m" };

/** Human-readable report; goes to stderr from the runtime hook, stdout from the CLI. */
export function renderDiagnosis(d: Diagnosis): string {
  const lines: string[] = [`under: diagnosing ${d.url}`];
  for (const l of d.layers) {
    const icon = l.layer === d.failingLayer ? ICON.bad : l.ok ? ICON.ok : ICON.dim;
    const detail = l.detail ?? l.code ?? "";
    lines.push(`  ${icon} ${l.layer.padEnd(LAYER_PAD)} ${detail}${l.ms ? `\x1b[2m (${l.ms} ms)\x1b[0m` : ""}`);
  }
  lines.push(`  → ${d.verdict}`);
  if (d.hint) lines.push(`     ${d.hint.replace(/\n/g, "\n     ")}`);
  return lines.join("\n") + "\n";
}
