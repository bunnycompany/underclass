/**
 * `under login <provider>` — paste a key once, `--free` (and anything else
 * that reads it) picks it up on every future run without an env var.
 *
 * Deliberately not OAuth: no local callback server, no browser redirect.
 * Just a prompt and a file, matching how config.ts already persists
 * models.json/auth.json (0o600, under underDir()) rather than inventing a
 * new mechanism for one provider.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { underDir } from "./config.js";

const SUPPORTED = ["openrouter", "orcarouter"] as const;
type SupportedProvider = (typeof SUPPORTED)[number];

const LOGIN_HINT: Record<SupportedProvider, string> = {
  openrouter: "Paste your OpenRouter API key (create one free at https://openrouter.ai/keys):",
  orcarouter: "Paste your OrcaRouter API key (https://www.orcarouter.ai — listing is public, chat needs a key):",
};

const LOGIN_SAVED: Record<SupportedProvider, string> = {
  openrouter: "Saved. `under --free` and `--provider openrouter` will use it — no OPENROUTER_API_KEY needed.",
  orcarouter: "Saved. `under --provider orcarouter` will use it — no ORCAROUTER_API_KEY needed.",
};

function credentialsPath(): string {
  return join(underDir(), "login.json");
}

function readCredentials(): Record<string, string> {
  try {
    return JSON.parse(readFileSync(credentialsPath(), "utf8"));
  } catch {
    return {};
  }
}

/** The saved key for a provider, or undefined if never logged in. */
export function savedApiKey(provider: string): string | undefined {
  return readCredentials()[provider];
}

export async function runLogin(provider: string | undefined): Promise<number> {
  if (!provider) {
    console.error(`under login: which provider? Try: under login ${SUPPORTED.join(" | ")}`);
    return 1;
  }
  if (!SUPPORTED.includes(provider as SupportedProvider)) {
    console.error(`under login: '${provider}' isn't supported yet. Try: ${SUPPORTED.join(", ")}`);
    return 1;
  }
  if (!process.stdin.isTTY) {
    console.error("under login: needs a real terminal to prompt for a key (stdin isn't a TTY).");
    return 1;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let key: string;
  try {
    console.log(LOGIN_HINT[provider as SupportedProvider]);
    key = (await rl.question("> ")).trim();
  } finally {
    rl.close();
  }
  if (!key) {
    console.error("under login: empty key, nothing saved.");
    return 1;
  }

  const dir = underDir();
  mkdirSync(dir, { recursive: true });
  const creds = readCredentials();
  creds[provider] = key;
  writeFileSync(credentialsPath(), JSON.stringify(creds, null, 2) + "\n", { mode: 0o600 });
  console.log(LOGIN_SAVED[provider as SupportedProvider]);
  return 0;
}
