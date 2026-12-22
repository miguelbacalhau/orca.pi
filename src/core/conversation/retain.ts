import { plainText } from "../layout/api.ts";
import { capText } from "../subagents/api.ts";

/** Any JSON object, none of whose fields is known to be what it should. */
export type Json = Record<string, unknown>;

/** The longest text kept of a message. */
export const MESSAGE_CAP = 256 * 1024;
/** The longest text kept of a tool's output: Pi's own tools cut theirs sooner. */
export const OUTPUT_CAP = 64 * 1024;
/** What is kept in all of a value whose shape is a tool's or an extension's. */
const VALUE_CAP = 256 * 1024;
/** How deep such a value is kept: the renderers' recursion ends with it. */
const VALUE_DEPTH = 24;

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point.
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

/** Text from another process, safe to draw. */
export const clean = (text: string): string =>
  CONTROL.test(text) ? plainText(text) : text;

/** `value` when it is text, cleaned and cut to `cap`; else "". */
export function keepText(
  value: unknown,
  cap = MESSAGE_CAP,
  keep: "head" | "tail" = "head",
): string {
  if (typeof value !== "string") return "";
  return clean(capText(value, cap, keep));
}

/** `value` as an object, whatever it is. */
export const object = (value: unknown): Json =>
  typeof value === "object" && value !== null ? (value as Json) : {};

/** `value` as a list, whatever it is. */
export const list = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

/** Any JSON value, its texts cleaned and cut, within `cap` characters in all. */
export function keepValue(value: unknown, cap = VALUE_CAP): unknown {
  let left = cap;
  const keep = (value: unknown, depth: number): unknown => {
    left -= 8;
    if (typeof value === "string") {
      const text = keepText(value, Math.max(64, Math.min(left, OUTPUT_CAP)));
      left -= text.length;
      return text;
    }
    if (typeof value !== "object" || value === null) return value;
    if (depth > VALUE_DEPTH) return "…";
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (const item of value) {
        if (left <= 0) break;
        items.push(keep(item, depth + 1));
      }
      return items;
    }
    const fields: [string, unknown][] = [];
    for (const [name, field] of Object.entries(value)) {
      if (left <= 0) break;
      fields.push([keepText(name, 256), keep(field, depth + 1)]);
    }
    return Object.fromEntries(fields);
  };
  return keep(value, 0);
}

/** The text blocks of a message's or a result's content, each kept. */
export function keepBlocks(
  content: unknown,
  cap = MESSAGE_CAP,
  keep: "head" | "tail" = "head",
): { type: "text"; text: string }[] {
  if (typeof content === "string")
    return [{ type: "text", text: keepText(content, cap, keep) }];
  return list(content).flatMap((raw) => {
    const block = object(raw);
    if (block.type === "text")
      return [{ type: "text" as const, text: keepText(block.text, cap, keep) }];
    // Named and not drawn: a screen above the input holds no image.
    if (block.type === "image")
      return [
        {
          type: "text" as const,
          text: `[image${block.mimeType ? `: ${keepText(block.mimeType, 64)}` : ""}]`,
        },
      ];
    return [];
  });
}
