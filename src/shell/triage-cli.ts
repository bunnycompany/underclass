import { triage } from "./triage.js";

/** Explicit opt-in; a pipe is read only with --stdin. Never re-runs the command. */
export async function runTriage(argv: string[]): Promise<number> {
  const flags = new Set<string>();
  while (argv[0]?.startsWith("--")) {
    const flag = argv.shift()!;
    if (!["--stdin", "--jepa", "--json"].includes(flag)) throw new Error(`unknown triage flag: ${flag}`);
    flags.add(flag);
  }
  const statusText = argv.shift() ?? "";
  if (!/^\d{1,3}$/.test(statusText) || Number(statusText) > 255 || argv.length === 0) {
    throw new Error('usage: danger triage [--stdin] [--jepa] [--json] <status> "<command>"');
  }
  let output = "";
  if (flags.has("--stdin")) {
    if (process.stdin.isTTY) throw new Error("--stdin requires piped captured output, not an interactive terminal");
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      const data = Buffer.from(chunk);
      size += data.length;
      if (size > 1024 * 1024) throw new Error("captured output exceeds 1 MiB; provide a focused excerpt");
      chunks.push(data);
    }
    output = Buffer.concat(chunks).toString("utf8");
  }
  const endpoint = flags.has("--jepa") ? process.env.UNDER_JEPA_TRIAGE_URL : undefined;
  if (flags.has("--jepa") && !endpoint) throw new Error("--jepa requires UNDER_JEPA_TRIAGE_URL pointing to an explicitly started loopback sidecar");
  const result = await triage({ command: argv.join(" "), status: Number(statusText), output }, { endpoint });
  console.log(flags.has("--json") ? JSON.stringify(result) :
    `${result.diagnosis} (${result.source}) — ${result.reason}${result.candidate ? ` Shadow candidate: ${result.candidate.diagnosis}.` : ""}${result.fallback ? ` ${result.fallback}.` : ""}`);
  return result.diagnosis === "unknown" ? 2 : 0;
}
