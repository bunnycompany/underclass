import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Restrict benchmark mutating-tool targets to the task checkout, including symlink resolution. */
export function withWorkspaceWrite<T extends ToolDefinition<any, any>>(tool: T, cwd: string): T {
  const execute = tool.execute.bind(tool);
  const root = realpathSync(resolve(cwd));
  const collectPaths = (value: unknown, paths: string[] = []): string[] => {
    if (!value || typeof value !== "object") return paths;
    if (Array.isArray(value)) {
      for (const item of value) collectPaths(item, paths);
      return paths;
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === "path" && typeof child === "string") paths.push(child);
      else if (child && typeof child === "object") collectPaths(child, paths);
    }
    return paths;
  };
  return {
    ...tool,
    description: `${tool.description} In this benchmark run, every file path this tool mutates must resolve inside the task checkout; scratch files outside it are rejected.`,
    promptGuidelines: [...(tool.promptGuidelines ?? []), "SWE benchmark mutations are restricted to the task checkout; do not use /tmp or other external scratch paths."],
    execute: (toolCallId, params, signal, onUpdate, ctx) => {
      const paths = collectPaths(params);
      if (paths.length === 0) throw new Error("mutating tool input must include at least one file path");
      for (const path of paths) {
        const target = resolve(root, path);
        let existing = target;
        while (!existsSync(existing)) {
          const parent = dirname(existing);
          if (parent === existing) throw new Error("cannot resolve write path parent");
          existing = parent;
        }
        const resolvedExisting = realpathSync(existing);
        if (!isWithin(root, target) || !isWithin(root, resolvedExisting)) {
          throw new Error("SWE benchmark mutation blocked: every target must resolve inside the task checkout; use repository-relative paths");
        }
      }
      return execute(toolCallId, params, signal, onUpdate, ctx);
    },
  } as T;
}
