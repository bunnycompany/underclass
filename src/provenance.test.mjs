/**
 * Provenance tests — provenance is only worth anything if it is true and always there.
 *
 * Ported from dangerOS/danger/test_provenance.py.
 * Two failure modes: a stamp that reports clean when dirty, and a stamp that omits itself.
 */

import { beforeEach, describe, it } from "node:test";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const distUrl = process.env.UNDER_DIST
  ? pathToFileURL(join(process.env.UNDER_DIST, "/"))
  : new URL("../dist/", import.meta.url);
const { gitState, servedModel, defaultEndpoint, endpointLines, stamp, stringifyStamp } = await import(new URL("provenance.js", distUrl));

// Every probe is deterministic; an accidental unstubbed request cannot reach a server.
beforeEach((t) => { t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected fetch"); }); });

function gitFixture(t) {
  const repo = mkdtempSync(join(tmpdir(), "under-provenance-git-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-C", repo, ...args], { encoding: "utf-8", timeout: 5000, env });
  git("init", "-q");
  return { repo, git };
}

const jsonResponse = (value) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

describe("Provenance - gitState", () => {
  it("reports the package tree not the cwd", () => {
    const g = gitState();
    if (!g.available) return; // skip if no git
    assert.match(g.sha, /^[0-9a-f]{7,40}$/);
    assert(typeof g.dirty === "boolean");
  });

  it("reports dirty tree as dirty", (t) => {
    const { repo, git } = gitFixture(t);
    writeFileSync(join(repo, "a.txt"), "one\n");
    git("add", "-A");
    git("commit", "-qm", "one");
    const clean = gitState(repo);
    assert.strictEqual(clean.dirty, false);
    assert.deepStrictEqual(clean.dirtyFiles, []);

    writeFileSync(join(repo, "a.txt"), "two\n");
    const dirty = gitState(repo);
    assert.strictEqual(dirty.dirty, true);
    assert(dirty.dirtyFiles.includes("a.txt"));
  });

  it("preserves whitespace and newline filenames and consumes rename source records", (t) => {
    const { repo, git } = gitFixture(t);
    const original = " original file ";
    const renamed = " renamed\n界.txt ";
    const untracked = " untracked\nfile ";
    writeFileSync(join(repo, original), "tracked\n");
    git("add", "--", original); git("commit", "-qm", "one");
    git("mv", "--", original, renamed);
    writeFileSync(join(repo, untracked), "new\n");
    const state = gitState(repo);
    assert.strictEqual(state.dirty, true);
    assert.deepStrictEqual([...state.dirtyFiles].sort(), [renamed, untracked].sort());
    assert(!state.dirtyFiles.includes(original));
  });

  it("no repo is a reported condition not an exception", (t) => {
    const repo = mkdtempSync(join(tmpdir(), "under-provenance-no-git-"));
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    const g = gitState(repo);
    assert("available" in g);
    assert.strictEqual(typeof g.available, "boolean");
    assert.strictEqual(g.available, false);
  });
});

describe("Provenance - stamp", () => {
  it("records the selected package release version", async () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const st = await stamp({ probe: false });
    assert.strictEqual(st.dangerVersion, pkg.version);
    assert.strictEqual(st.dangerVersion, "0.0.1-alpha.2");
  });

  it("records tool descriptions not just names", async () => {
    const specs = [{ name: "disk_usage", description: "Check disk space" }, { name: "shell", description: "Run a command" }];
    const st = await stamp({ toolSpecs: specs, probe: false });
    assert.strictEqual(st.tools?.length, 2);
    const byName = {};
    for (const t of st.tools) byName[t.name] = t.description;
    assert("disk_usage" in byName);
    assert(byName["disk_usage"].trim().length > 0);
  });

  it("never records an API key", async () => {
    const described = Object.freeze({ provider: "anthropic", model: "m", maxTokens: 2048,
      apiKey: "sk-ant-SECRETVALUE", headers: { Authorization: "Bearer SECRETVALUE" },
      arbitrary: { secret: "SECRETVALUE" }, served: { quantization: "unverified", token: "SECRETVALUE" },
      toJSON() { throw new Error("client serialization hook must not run"); } });
    const st = await stamp({ client: { describe: () => described }, probe: false });
    const json = JSON.stringify(st);
    assert(!json.includes("SECRETVALUE"));
    assert.strictEqual(st.model?.provider, "anthropic");
    assert.deepStrictEqual(st.model, { provider: "anthropic", model: "m", maxTokens: 2048 });
    assert.strictEqual(described.apiKey, "sk-ant-SECRETVALUE");
    assert(!stringifyStamp(st).includes("SECRETVALUE"));
  });

  it("local client records its endpoint", async () => {
    const st = await stamp({ client: { describe: () => ({ provider: "local", model: "m", endpoint: "http://box:1234/v1/", maxTokens: 2048 }) }, probe: false });
    assert.strictEqual(st.model?.model, "m");
    // stamp records the client's endpoint. It does not choose its inference API.
    assert.strictEqual(st.model?.endpoint, "http://box:1234/v1/");
    assert.strictEqual(st.model?.maxTokens, 2048);
  });

  it("preserves provider routes while stripping URL credentials, queries and fragments", async () => {
    for (const [provider, route] of [["anthropic", "/v1/messages"], ["openai", "/v1/responses"], ["ollama", "/api/generate"], ["local", "/v1/chat/completions"]]) {
      const st = await stamp({ client: { describe: () => ({ provider,
        endpoint: `https://user:URLSECRET@box:1234${route}?api_key=QUERYSECRET&version=1#FRAGMENTSECRET` }) }, probe: false });
      assert.strictEqual(st.model.endpoint, `https://box:1234${route}`);
      assert(!JSON.stringify(st).includes("SECRET"));
    }
  });

  it("drops malformed endpoint and non-scalar model metadata", async () => {
    const st = await stamp({ client: { describe: () => ({ provider: "local", model: { apiKey: "SECRETVALUE" },
      maxTokens: { token: "SECRETVALUE" }, endpoint: "not a URL?token=SECRETVALUE" }) }, probe: false });
    assert.deepStrictEqual(st.model, { provider: "local" });
  });

  it("redacts argv credential flags and URL authentication without changing process argv", async (t) => {
    const previous = process.argv;
    const args = ["--api-key", "ARGSECRET", "--api_key=EQUALSECRET", "--token", "TOKENSECRET", // gitleaks:allow -- synthetic argv redaction fixtures
      "--authorization=Bearer AUTHSECRET", "--base-url", "https://u:PASSSECRET@box/v1?token=URLSECRET#HASHSECRET",
      "--endpoint=https://box/v1/messages?key=OTHERSECRET", "--model", "ordinary-model"];
    process.argv = [previous[0], previous[1], ...args];
    t.after(() => { process.argv = previous; });
    const st = await stamp({ probe: false });
    assert.deepStrictEqual(st.argv, ["--api-key", "[REDACTED]", "--api_key=[REDACTED]", "--token", "[REDACTED]",
      "--authorization=[REDACTED]", "--base-url", "https://box/v1", "--endpoint=https://box/v1/messages", "--model", "ordinary-model"]);
    assert(!JSON.stringify(st).includes("SECRET"));
    assert.deepStrictEqual(process.argv.slice(2), args);
  });

  it("redacts nested extra credentials and prevents extras overriding safe built-in fields", async () => {
    const extras = { apiKey: "TOPSECRET", details: { label: "keep", access_token: "NESTEDSECRET", apiToken: "APITOKENSECRET",
      endpoint: " https://u:PASSSECRET@box/path?key=QUERYSECRET ", rows: [{ password: "ARRAYSECRET" }] },
      model: { apiKey: "OVERRIDESECRET" }, argv: ["OVERRIDESECRET"], dangerVersion: "OVERRIDESECRET" };
    const st = await stamp({ ...extras, probe: false });
    assert.strictEqual(st.apiKey, "[REDACTED]");
    assert.strictEqual(st.details.label, "keep");
    assert.strictEqual(st.details.access_token, "[REDACTED]");
    assert.strictEqual(st.details.apiToken, "[REDACTED]");
    assert.strictEqual(st.details.endpoint, "https://box/path");
    assert.strictEqual(st.details.rows[0].password, "[REDACTED]");
    assert.strictEqual(st.model, undefined);
    assert.strictEqual(st.dangerVersion, "0.0.1-alpha.2");
    assert(!JSON.stringify(st).includes("SECRET"));
    assert.strictEqual(extras.details.access_token, "NESTEDSECRET");
    const json = stringifyStamp({ argv: ["--api-key", "SERIALSECRET"], authorization: "SERIALSECRET" });
    assert(!json.includes("SERIALSECRET"));
  });

  it("a client without describe is named not skipped", async () => {
    class MockClient {}
    const st = await stamp({ client: new MockClient(), probe: false });
    assert.strictEqual(st.model?.provider, "MockClient");
  });

  it("extras land at the top level", async () => {
    const st = await stamp({ maxIters: 8, trials: 5, probe: false });
    assert.strictEqual(st.maxIters, 8);
    assert.strictEqual(st.trials, 5);
  });

  it("the whole stamp is JSON serializable", async () => {
    const st = await stamp({ client: { describe: () => ({ provider: "local", model: "m", endpoint: "http://x/v1" }) }, toolSpecs: [{ name: "x", description: "y" }], maxIters: 8, probe: false });
    const json = stringifyStamp(st);
    const parsed = JSON.parse(json);
    assert(parsed.tools);
  });
});

describe("Provenance - servedModel probe", () => {
  it("unreachable server returns null", async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("fixture connection refused"); });
    const res = await servedModel("http://127.0.0.1:9/v1/chat/completions", "m", 250);
    assert.strictEqual(res, null);
    assert.strictEqual(fetch.mock.callCount(), 1);
  });

  it("empty endpoint returns null", async () => {
    const res = await servedModel("", "m");
    assert.strictEqual(res, null);
    assert.strictEqual(globalThis.fetch.mock.callCount(), 0);
  });

  it("garbage response returns null", async (t) => {
    const bodies = ["not JSON", "null", '{"data":{}}'];
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(bodies.shift()));
    for (let i = 0; i < 3; i++) assert.strictEqual(await servedModel("http://box/v1", "m"), null);
    assert.strictEqual(fetch.mock.callCount(), 3);
  });

  it("model absent from list returns null", async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async () => jsonResponse({ data: [{ id: "other", quantization: "Q4" }] }));
    assert.strictEqual(await servedModel("http://box/v1/chat/completions", "m"), null);
    assert.strictEqual(fetch.mock.calls[0].arguments[0], "http://box/api/v0/models");
  });

  it("reports quantization when server has one", async (t) => {
    const metadata = { quantization: "Q4_K_M", arch: "llama", max_context_length: 32768,
      loaded_context_length: 8192, state: "loaded", publisher: "fixture" };
    const fetch = t.mock.method(globalThis, "fetch", async () => jsonResponse({ data: [null, { id: "m", ...metadata, apiKey: "SECRETVALUE" }] }));
    assert.deepStrictEqual(await servedModel("http://box/proxy/v1/", "m"), metadata);
    assert.strictEqual(fetch.mock.calls[0].arguments[0], "http://box/proxy/api/v0/models");
  });

  it("probe can be switched off", async () => {
    const st = await stamp({ client: { describe: () => ({ provider: "local", model: "m", endpoint: "http://x/v1" }) }, probe: false });
    assert(st.model);
    assert.strictEqual(globalThis.fetch.mock.callCount(), 0);
  });

  it("default endpoint prefers the environment", async (t) => {
    const prior = process.env.DANGER_BASE_URL;
    t.after(() => { if (prior === undefined) delete process.env.DANGER_BASE_URL; else process.env.DANGER_BASE_URL = prior; });
    process.env.DANGER_BASE_URL = "http://picked/v1";
    assert.strictEqual(defaultEndpoint(), "http://picked/v1");
  });

  it("local stamp probes the supplied base URL and records metadata without mutating the client", async (t) => {
    // The old empty config-fallback test asserted no behavior: defaultEndpoint
    // has no config reader. Exercise the actual local-probe contract instead.
    const described = Object.freeze({ provider: "local", model: "m", endpoint: "http://box/v1" });
    const fetch = t.mock.method(globalThis, "fetch", async () => jsonResponse({ data: [{ id: "m", quantization: "Q8", max_context_length: 16384 }] }));
    const st = await stamp({ client: { describe: () => described } });
    assert.deepStrictEqual(st.model, { ...described, served: { quantization: "Q8", max_context_length: 16384 } });
    assert.strictEqual(fetch.mock.callCount(), 1);
    assert.strictEqual(fetch.mock.calls[0].arguments[0], "http://box/api/v0/models");
    assert(!Object.hasOwn(described, "served"));
  });

  it("unusable config falls back instead of raising", async () => {
    const res = defaultEndpoint("NONEXISTENT_ENV_VAR_12345");
    assert.strictEqual(res, "http://localhost:1234/v1");
  });

  it("HTTP failure and metadata with invalid value types produce no served record", async (t) => {
    const responses = [new Response("denied", { status: 401 }), jsonResponse({ data: [{ id: "m", quantization: { token: "SECRET" }, max_context_length: "SECRET" }] })];
    t.mock.method(globalThis, "fetch", async () => responses.shift());
    assert.strictEqual(await servedModel("http://box/v1", "m"), null);
    assert.strictEqual(await servedModel("http://box/v1", "m"), null);
  });

  it("only local clients probe and endpoint banners omit authentication", async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async () => jsonResponse({ data: [{ id: "m", quantization: "Q4" }] }));
    await stamp({ client: { describe: () => ({ provider: "anthropic", endpoint: "https://box/v1/messages" }) } });
    assert.strictEqual(fetch.mock.callCount(), 0);
    const lines = await endpointLines("https://u:PASSSECRET@box/v1?token=QUERYSECRET#HASHSECRET", ["m"]);
    assert.strictEqual(lines[0], "endpoint https://box/v1");
    assert(lines[1].includes("Q4"));
    assert.strictEqual(fetch.mock.calls[0].arguments[0], "https://box/api/v0/models");
    assert(!lines.join("\n").includes("SECRET"));
  });
});

console.log("All provenance tests defined — run with: node --test src/provenance.test.mjs");
