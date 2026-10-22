/**
 * Configures undici's global dispatcher directly, bypassing pi's own
 * `configureHttpDispatcher` (real, and it already sets `allowH2: false` —
 * see node_modules/@earendil-works/pi-coding-agent/dist/core/http-dispatcher.js —
 * but it is not re-exported from the SDK's public `dist/index.js`, confirmed
 * live via `"configureHttpDispatcher" in sdk` → false, and every deep-import
 * path is blocked by the package's `exports` map). `undici` itself is a real,
 * public dependency of pi's SDK, so this replicates the same configuration
 * from `under`'s own code instead of waiting on an export that doesn't exist.
 *
 * Without this, undici's default global dispatcher negotiates HTTP/2 with
 * any origin that offers it over ALPN — Cloudflare-fronted APIs (OpenRouter,
 * many providers) do. A live-reproduced failure: a long turn against
 * openrouter.ai left a stale H2 session in the connection pool, and the next
 * request on it failed with ERR_HTTP2_INVALID_SESSION at the HTTP layer —
 * DNS/TCP/TLS all clean, undiagnosable as anything but "the network is
 * broken" without net-diagnose.ts. `allowH2: false` forces HTTP/1.1, which
 * doesn't have this failure mode (no persistent multiplexed session to go
 * stale). It also raises the previously-unconfigurable ~300s undici
 * headers/body timeout ceiling — the same ceiling `UND_ERR_HEADERS_TIMEOUT`
 * hits on a slow reasoning model with a long prompt.
 */
import { EventEmitter } from "node:events";
import * as undici from "undici";

const DEFAULT_IDLE_TIMEOUT_MS = 1_200_000;

const ignoreUndiciDispatcherError = (_error: unknown) => {};

// Same rationale as pi's own withUndiciErrorListener: undici can emit an
// internal Client "error" while terminating a mid-stream fetch body: the
// body stream still rejects through reader.read(), this only stops
// EventEmitter's unhandled-"error" special case from crashing the process.
function withUndiciErrorListener<T>(dispatcher: T): T {
  if (dispatcher instanceof EventEmitter) {
    EventEmitter.prototype.on.call(dispatcher, "error", ignoreUndiciDispatcherError);
  }
  return dispatcher;
}

function createUndiciClient(origin: string | URL, options?: undici.Client.Options) {
  return withUndiciErrorListener(new undici.Client(origin, options));
}

function createUndiciOriginDispatcher(origin: string | URL, options: Record<string, unknown>) {
  if (options.connections === 1) {
    return createUndiciClient(origin, options as undici.Client.Options);
  }
  return withUndiciErrorListener(
    new undici.Pool(origin, { ...(options as undici.Pool.Options), factory: createUndiciClient }),
  );
}

let configured = false;

/**
 * Idempotent by design (call sites don't need to coordinate): the first call
 * wins for `install()` (matching pi's own guard against double-installing
 * fetch globals), but a later call with a different timeout still replaces
 * the dispatcher, since `--timeout` is only known after arg parsing while
 * this needs to run before any request — see index.ts's two call sites.
 */
export function configureHttpDispatcher(idleTimeoutMs: number = DEFAULT_IDLE_TIMEOUT_MS): void {
  const dispatcher = withUndiciErrorListener(
    new undici.EnvHttpProxyAgent({
      allowH2: false,
      bodyTimeout: idleTimeoutMs,
      headersTimeout: idleTimeoutMs,
      clientFactory: createUndiciClient,
      factory: createUndiciOriginDispatcher,
    } as undici.EnvHttpProxyAgent.Options),
  );
  undici.setGlobalDispatcher(dispatcher);
  if (!configured) {
    // Same Node 26 gotcha pi's own code works around: the bundled global
    // fetch can consume compressed responses through npm undici's dispatcher
    // without decompressing them, failing response.json() silently later.
    undici.install?.();
    configured = true;
  }
}
