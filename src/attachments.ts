import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { imageMimeType } from "./repl-input.js";

export function attachmentPath(value: string): string {
  let path = value.trim().replace(/^@/, "");
  if ((path.startsWith('"') && path.endsWith('"')) || (path.startsWith("'") && path.endsWith("'"))) path = path.slice(1, -1);
  path = path.replace(/\\([ ()[\]'"&;])/g, "$1");
  if (path.startsWith("file://")) path = decodeURIComponent(new URL(path).pathname);
  if (path.startsWith("~/")) path = resolve(homedir(), path.slice(2));
  return resolve(path);
}

export async function prepareAttachment(value: string): Promise<{
  text?: string;
  image?: { type: "image"; data: string; mimeType: string };
}> {
  const path = attachmentPath(value);
  // A named pipe must not hang the REPL before we can reject non-files.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("attach a regular file");
    if (stat.size > 12 * 1024 * 1024) throw new Error("attachment exceeds 12 MiB");
    bytes = Buffer.alloc(Math.min(stat.size + 1, 12 * 1024 * 1024 + 1));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    bytes = bytes.subarray(0, bytesRead);
    if (bytes.length > 12 * 1024 * 1024) throw new Error("attachment exceeds 12 MiB");
  } finally { await file.close(); }
  const mimeType = imageMimeType(bytes);
  if (mimeType) return { image: { type: "image", data: bytes.toString("base64"), mimeType } };
  let text: string;
  if (bytes.subarray(0, 5).toString() === "%PDF-" || extname(path).toLowerCase() === ".pdf") {
    text = await new Promise<string>((accept, reject) => {
      execFile("pdftotext", ["-layout", path, "-"], { timeout: 15_000, maxBuffer: 1024 * 1024, encoding: "utf8" }, (error, stdout) => {
        if (error) reject(new Error((error as NodeJS.ErrnoException).code === "ENOENT"
          ? "PDF extraction needs pdftotext (macOS: brew install poppler). Attach extracted text or page images instead."
          : `PDF extraction failed: ${error.message}`));
        else accept(stdout);
      });
    });
    if (!text.trim()) throw new Error("PDF has no extractable text; attach page images or OCR text");
  } else {
    if (bytes.includes(0)) throw new Error("unsupported binary attachment; use text, PDF, PNG, JPEG, GIF, or WebP");
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }
  if (text.length > 100_000) throw new Error("text attachment exceeds 100,000 characters; attach a smaller excerpt");
  return { text: `Attached file: ${basename(path)}\n\n${text}` };
}
