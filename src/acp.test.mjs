/**
 * ACP stdio handshake — T3 Code spawns `under agent stdio` the same way it
 * spawns Grok. Initialize must reply on stdout as NDJSON with no banner.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "dist", "index.js");
if (!existsSync(CLI)) {
  console.error(`acp: ${CLI} missing — run npm run build -w underclass first`);
  process.exit(1);
}

let pass = 0;
let fail = 0;
function check(cond, label, detail = "") {
  if (cond) {
    pass++;
    console.log(`  ok   ${label}`);
  } else {
    fail++;
    console.log(`  FAIL ${label}${detail ? " -- " + detail : ""}`);
  }
}

function rpc(child, msg) {
  child.stdin.write(JSON.stringify(msg) + "\n");
}

function collectLines(child, ms = 4000) {
  return new Promise((resolve, reject) => {
    const lines = [];
    let buf = "";
    const onData = (chunk) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        lines.push(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    };
    child.stdout.on("data", onData);
    const t = setTimeout(() => {
      child.stdout.off("data", onData);
      resolve(lines);
    }, ms);
    child.once("error", (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

async function handshake(args) {
  const child = spawn(process.execPath, [CLI, ...args], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = collectLines(child, 2500);
  rpc(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
  rpc(child, { jsonrpc: "2.0", id: 2, method: "authenticate", params: { methodId: "cached_token" } });
  rpc(child, { jsonrpc: "2.0", id: 3, method: "session/new", params: { cwd: process.cwd() } });
  const lines = await pending;
  child.kill("SIGTERM");
  return lines.map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return { raw: l };
    }
  });
}

const msgs = await handshake(["agent", "stdio"]);
const init = msgs.find((m) => m.id === 1);
const auth = msgs.find((m) => m.id === 2);
const neu = msgs.find((m) => m.id === 3);
check(init?.result?.protocolVersion === 1, "acp: initialize protocolVersion 1", JSON.stringify(init));
check(init?.result?.authMethods?.[0]?.id === "cached_token", "acp: advertises cached_token");
check(Boolean(auth && "result" in auth), "acp: authenticate ok");
check(typeof neu?.result?.sessionId === "string" && neu.result.sessionId.length > 0, "acp: session/new id");
check(neu?.result?.models?.currentModelId === "under", "acp: session model is under");
check(!msgs.some((m) => m.raw), "acp: stdout is only NDJSON", JSON.stringify(msgs.filter((m) => m.raw)));

const flagged = await handshake(["--permission-mode", "auto", "agent", "stdio"]);
check(flagged.some((m) => m.id === 1 && m.result?.protocolVersion === 1), "acp: grok-shaped --permission-mode auto agent stdio");

const freeFlagged = await handshake(["--free", "agent", "stdio"]);
check(
  freeFlagged.some((m) => m.id === 1 && m.result?.protocolVersion === 1),
  "acp: --free agent stdio still ACP (does not resolve a model first)",
);
check(!freeFlagged.some((m) => m.raw), "acp: --free agent stdio stdout is only NDJSON");

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
