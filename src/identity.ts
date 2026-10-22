/** `_` mode: `_` shim, `UNDER_IDENTITY=_`, or `under --free`. */
export function isUnderscoreMode(): boolean {
  if (process.env.UNDER_IDENTITY === "_") return true;
  if (process.argv.includes("--free")) return true;
  const names = [process.argv[0], process.argv[1]].filter(Boolean) as string[];
  return names.some((n) => /(^|\/)_$/.test(n.replace(/\.js$/, "")));
}

export function ident(): { name: string; prompt: string; tag: string } {
  if (isUnderscoreMode()) return { name: "_", prompt: "_> ", tag: "_" };
  return { name: "under", prompt: "under> ", tag: "under" };
}
