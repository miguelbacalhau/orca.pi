import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, resolve } from "node:path";
import {
  type BeforeAgentStartEventResult,
  DEFAULT_MAX_BYTES,
  formatDimensionNote,
  resizeImage,
  truncateHead,
} from "@earendil-works/pi-coding-agent";

/** A `CustomMessage`'s structured content, without naming pi-ai's types. */
type Content = Exclude<
  NonNullable<BeforeAgentStartEventResult["message"]>["content"],
  string
>;
export type ContentBlock = Content[number];
export type ImageBlock = Extract<ContentBlock, { type: "image" }>;

/** One loaded path, as the transcript line reports it. */
export interface LoadedFile {
  /** The path as the user typed it. */
  path: string;
  kind: "text" | "directory" | "image";
  /** Lines of a text file that were loaded, or entries of a directory. */
  lines: number;
  truncated: boolean;
}

export interface Loaded {
  /** Every `<file>` block, in mention order; empty when nothing loaded. */
  text: string;
  images: ImageBlock[];
  files: LoadedFile[];
  /** Existing paths that could not be loaded, for a warning. */
  skipped: string[];
}

/** The inline image formats pi sends, by extension (`utils/mime.js`). */
const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/**
 * Bytes read from a text file. `truncateHead` keeps `DEFAULT_MAX_BYTES` of
 * them at most, so the margin only lets it report a few more total lines.
 */
const READ_LIMIT = DEFAULT_MAX_BYTES * 4;

/** Punctuation a sentence leaves on a path: `see @src/index.ts.` */
const TRAILING_PUNCTUATION = /[.,;:!?)\]]+$/;

function expandHome(path: string): string {
  if (path === "~") return homedir();
  return path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : path;
}

/**
 * The absolute path `mention` names, or undefined when nothing is there —
 * which is how `@someone` and `@types/node` fall out and stay plain text.
 */
async function locate(
  mention: string,
  cwd: string,
): Promise<{ absolute: string; directory: boolean } | undefined> {
  const bare = mention.replace(TRAILING_PUNCTUATION, "");
  for (const candidate of bare === mention ? [mention] : [mention, bare]) {
    if (candidate === "") continue;
    const absolute = resolve(cwd, expandHome(candidate));
    try {
      const stats = await stat(absolute);
      if (stats.isFile() || stats.isDirectory()) {
        return { absolute, directory: stats.isDirectory() };
      }
    } catch {
      // Not there under this spelling.
    }
  }
  return undefined;
}

const fileBlock = (absolute: string, body: string): string =>
  body === ""
    ? `<file name="${absolute}"></file>\n`
    : `<file name="${absolute}">\n${body}\n</file>\n`;

/** A one-level listing, directories first-class with a `/` suffix. */
async function listDirectory(absolute: string): Promise<string[]> {
  const entries = await readdir(absolute, { withFileTypes: true });
  return entries
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .sort((a, b) => a.localeCompare(b));
}

/** The head of a file, and whether the file goes on past it. */
async function readHead(
  absolute: string,
): Promise<{ bytes: Buffer; partial: boolean }> {
  const handle = await open(absolute, "r");
  try {
    const buffer = Buffer.alloc(READ_LIMIT + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return {
      bytes: buffer.subarray(0, Math.min(bytesRead, READ_LIMIT)),
      partial: bytesRead > READ_LIMIT,
    };
  } finally {
    await handle.close();
  }
}

/**
 * A text file's body under the `read` tool's own limits, ending — when cut —
 * with a line that says so and names `read` for the rest. Undefined for a
 * binary file.
 */
async function readText(
  absolute: string,
): Promise<{ body: string; lines: number; truncated: boolean } | undefined> {
  const { bytes, partial } = await readHead(absolute);
  if (bytes.includes(0)) {
    return undefined;
  }
  const head = truncateHead(bytes.toString("utf-8").replace(/^﻿/, ""));
  const truncated = head.truncated || partial;
  if (!truncated) {
    return { body: head.content, lines: head.outputLines, truncated };
  }
  const total = partial ? "" : ` of ${head.totalLines}`;
  const note =
    head.outputLines === 0
      ? "[Truncated: the first line alone exceeds the size limit. Use the read tool or bash to see this file.]"
      : `[Truncated: showing the first ${head.outputLines} lines${total}. Use the read tool with offset=${head.outputLines + 1} for the rest.]`;
  return {
    body: head.content === "" ? note : `${head.content}\n${note}`,
    lines: head.outputLines,
    truncated,
  };
}

/**
 * Load every mentioned path that exists under `cwd` — or outside it, where
 * the user typed such a path — in the format of pi's CLI `@file`
 * (`cli/file-processor.js`). A mention that names nothing is dropped
 * silently; one that exists but cannot be loaded is reported in `skipped`.
 */
export async function loadMentions(
  paths: string[],
  cwd: string,
): Promise<Loaded> {
  const loaded: Loaded = { text: "", images: [], files: [], skipped: [] };
  const seen = new Set<string>();
  for (const path of paths) {
    const found = await locate(path, cwd);
    if (found === undefined || seen.has(found.absolute)) continue;
    seen.add(found.absolute);
    const { absolute } = found;
    try {
      if (found.directory) {
        const entries = await listDirectory(absolute);
        loaded.text += fileBlock(absolute, entries.join("\n"));
        loaded.files.push({
          path,
          kind: "directory",
          lines: entries.length,
          truncated: false,
        });
        continue;
      }
      const mimeType = IMAGE_TYPES[extname(absolute).toLowerCase()];
      if (mimeType !== undefined) {
        const image = await resizeImage(await readFile(absolute), mimeType);
        if (image === null) {
          loaded.skipped.push(path);
          continue;
        }
        loaded.images.push({
          type: "image",
          mimeType: image.mimeType,
          data: image.data,
        });
        loaded.text += fileBlock(absolute, formatDimensionNote(image) ?? "");
        loaded.files.push({ path, kind: "image", lines: 0, truncated: false });
        continue;
      }
      const text = await readText(absolute);
      if (text === undefined) {
        loaded.skipped.push(path);
        continue;
      }
      loaded.text += fileBlock(absolute, text.body);
      loaded.files.push({
        path,
        kind: "text",
        lines: text.lines,
        truncated: text.truncated,
      });
    } catch {
      loaded.skipped.push(path);
    }
  }
  return loaded;
}
