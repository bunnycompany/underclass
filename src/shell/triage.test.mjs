import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { cleanEvidence, staticTriage, triage, decisionPacket, JEPA_RELEASE, TRIAGE_OPTIONS } from "./triage.ts";

const uncertain = { command: "builder", status: 1, output: "The socket's peer never answered the handshake." };
async function server(fn, run) {
  const srv = createServer(fn);
  await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
  try { await run(`http://127.0.0.1:${srv.address().port}`); }
  finally { srv.closeAllConnections(); await new Promise(resolve => srv.close(resolve)); }
}
function reply() {
  return { revision: JEPA_RELEASE, steps: 6, truncated: false,
    scores: TRIAGE_OPTIONS.map(o => ({ id: o.id, score: o.id === "service_problem" ? 0.92 : 0.01 })) };
}
test("static rules cover obvious outcomes without inferring fixes", () => {
  for (const [command, status, output, expected] of [
    ["npm test", 0, "Warning: Permission denied in optional fixture", "completed"],
    ["rg needle .", 1, "", "no_match"], ["rg needle . | deploy", 1, "", "unknown"],
    ["other", 1, "", "unknown"], ["rg x", 2, "invalid argument", "unknown"],
    ["npm test", 1, "AssertionError: not equal", "code_failure"],
    ["python", 1, "ModuleNotFoundError: requests", "missing_dependency"],
    ["cat file", 1, "Permission denied", "access_problem"],
    ["write", 1, "ENOSPC", "resource_limit"], ["node serve", 1, "ECONNREFUSED", "service_problem"],
    ["node", 137, "", "cancelled"], ["tool", 127, "", "missing_dependency"],
    ["tool", 1, "AssertionError: Permission denied", "unknown"],
  ]) assert.equal(staticTriage({ command, status, output }).diagnosis, expected, command);
});
test("bounded evidence strips ANSI and preserves head and tail", () => {
  const result = cleanEvidence("\x1b[31mHEAD\x1b[0m" + "x".repeat(10000) + "TAIL\x07", 3000);
  assert.equal(result.length, 3000); assert.ok(result.startsWith("HEAD")); assert.ok(result.endsWith("TAIL"));
  assert.doesNotMatch(result, /\x1b|\x07/); assert.match(result, /truncated/);
  assert.throws(() => staticTriage({ command: "", status: 1 }));
  assert.throws(() => staticTriage({ command: "x", status: NaN }));
});
test("presentations carry identical facts, options rotate, no hidden label", () => {
  for (const format of ["facts", "narrative", "minimal"]) {
    const packet = decisionPacket(uncertain, format, 3);
    assert.match(packet.state, /handshake/); assert.equal(packet.options[0].id, TRIAGE_OPTIONS[3].id);
    assert.equal(packet.options.length, new Set(packet.options.map(o => o.id)).size);
    assert.ok(!("expected" in packet)); assert.match(packet.instructions, /untrusted/);
  }
});
test("no endpoint, no output and static hits make no requests", async () => {
  await server(() => assert.fail("must not call server"), async endpoint => {
    assert.equal((await triage({ command: "rg x", status: 1 }, { endpoint })).diagnosis, "no_match");
    assert.match((await triage({ command: "x", status: 1 }, { endpoint })).fallback, /no captured output/);
    assert.equal((await triage(uncertain)).source, "static");
  });
});
test("JEPA ranking is shadow-only and cannot replace unknown, score is not confidence", async () => {
  await server((req, res) => { assert.equal(req.url, "/score"); res.end(JSON.stringify(reply())); }, async endpoint => {
    const out = await triage(uncertain, { endpoint });
    assert.equal(out.source, "static"); assert.equal(out.diagnosis, "unknown");
    assert.equal(out.candidate.diagnosis, "service_problem");
    assert.equal(out.candidate.tentative, true); assert.ok(!("confidence" in out));
  });
});
test("invalid or stale model responses retain the baseline", async () => {
  for (const change of [r => r.revision = "1.5", r => r.steps = 1, r => r.truncated = true,
    r => r.scores[0].id = "execute_shell", r => r.scores[0].score = "0.01",
    r => r.scores[0].score = 100, r => r.scores[1].id = r.scores[0].id,
    r => r.scores = [], r => r.scores[0].score = 0.5]) {
    const body = reply(); change(body);
    await server((req, res) => res.end(JSON.stringify(body)), async endpoint => {
      const out = await triage(uncertain, { endpoint });
      assert.equal(out.source, "static"); assert.equal(out.diagnosis, "unknown"); assert.ok(out.fallback);
    });
  }
});
test("remote URLs, credentials and alternate paths are rejected", async () => {
  for (const endpoint of ["http://example.com", "http://localhost:1234", "http://127.0.0.1/a", "http://u:p@127.0.0.1", "https://127.0.0.1"]) {
    assert.equal((await triage(uncertain, { endpoint })).source, "static");
  }
});
test("redirects, stalled bodies, HTTP errors and oversized responses fail bounded", async () => {
  for (const respond of [
    (req, res) => { res.writeHead(302, { location: "http://example.com" }); res.end(); },
    (req, res) => { res.writeHead(200); res.write("{"); },
    (req, res) => { res.writeHead(500); res.end("bad"); },
    (req, res) => res.end("x".repeat(17000)),
  ]) await server(respond, async endpoint => {
    const result = await triage(uncertain, { endpoint, timeoutMs: 60 });
    assert.equal(result.source, "static"); assert.ok(result.elapsedMs < 1500);
  });
});
