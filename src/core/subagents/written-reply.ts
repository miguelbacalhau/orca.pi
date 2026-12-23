import { plainText } from "../layout/api.ts";

/** How deep a value is laid out; what lies deeper is shown as JSON. */
const DEPTH = 8;

/** The fields of our agents' answers that hold a command or a script. */
const CODE_FIELD = /^(?:command|args|run|candidate|check)$/;

type Fields = [name: string, value: unknown][];

/** A text as Markdown: prose, or code. */
type Write = (text: string) => string;

/**
 * Code of one line, a web address, or bold words. The first two hold no `]:`,
 * which could make the line a link's definition, and those are not drawn.
 */
const KEPT =
  /(?<!`)`(?:(?!\]:)[^`\n])+`(?!`)|(?:https?|ftp):\/\/[^\s<>`\]]*[^\s<>`.,:;!?'")\]*_~]|(?<![\w*/])\*\*(?=[^\s*/.])([^\n]{0,500}?[^\s*/])\*\*(?![\w*/])/;

/** Every character Markdown has a use for within a line. */
const SPECIAL = /[\\`*_~$<\]#]|(?<=www)\./;

const INLINE = new RegExp(`${KEPT.source}|${SPECIAL.source}`, "gi");

/**
 * Text within a line: what an agent clearly wrote as Markdown stays, and any
 * other special character is one of a path, a pattern or a command.
 */
const inlined = (text: string): string =>
  text
    .replace(INLINE, (found: string, bold?: string) => {
      if (bold !== undefined) return `**${inlined(bold)}**`;
      if (found.length === 1) return `\\${found}`;
      return found.startsWith("`") ? found : `<${found}>`;
    })
    // Pi's Markdown takes `\\[` for a formula at the start of a paragraph, even
    // when its backslash is escaped.
    .replace(/^\\\\(?=\[)/, "`\\`");

/** A text of one line, which starts no list, heading or quote. */
const line = (text: string): string =>
  inlined(text.trim())
    .replace(/^(?=[-+>])/, "\\")
    .replace(/^(\d{1,9})(?=[.)](?:\s|$))/, "$1\\");

/** An agent's text of several lines, with its lists, headings and code. */
function lines(text: string): string {
  let fence: string | undefined;
  let listed = false;
  // After an empty row, and outside a list, an indented one is code.
  let afterEmpty = true;
  const rows = text.split("\n").map((row) => {
    if (fence !== undefined) {
      const end = /^ *(`{3,}|~{3,}) *$/.exec(row)?.[1];
      if (end?.startsWith(fence)) fence = undefined;
      return row;
    }
    if (afterEmpty && !listed && /^ {4}/.test(row)) return row;
    const item = /^ *(?:[-*+]|\d{1,9}[.)]) /.test(row);
    if (item) listed = true;
    else if (afterEmpty && /^\S/.test(row)) listed = false;
    afterEmpty = row.trim() === "";
    fence = /^ *(?:(?:[-*+]|\d{1,9}[.)]) +)*(`{3,}(?!`)|~{3,}(?!~))[^`]*$/.exec(
      row,
    )?.[1];
    if (fence !== undefined) return row;
    const lead = /^ *(?:(?:[-*+>]|\d{1,9}[.)]|#{1,6}) +)*/.exec(row)?.[0] ?? "";
    return lead + inlined(row.slice(lead.length));
  });
  // A fence left open would take in all that follows.
  if (fence !== undefined) rows.push(fence);
  return rows.join("\n");
}

/** An agent's text as Markdown that draws all of it. */
function prose(text: string): string {
  // Pi's Markdown draws a tab as three spaces, before it reads the text.
  const plain = plainText(text)
    .replace(/\t/g, "   ")
    .replace(/^(?: *\n)+/, "")
    .trimEnd();
  if (plain === "") return "_none_";
  return plain.includes("\n") ? lines(plain) : line(plain);
}

/** A command or a script, to the letter: a fence where it has several lines. */
function code(text: string): string {
  const plain = plainText(text).trimEnd();
  if (plain === "") return "_none_";
  const runs = plain.match(/`+/g) ?? [];
  const longest = runs.reduce((most, run) => Math.max(most, run.length), 0);
  if (plain.includes("\n")) {
    const fence = "`".repeat(Math.max(3, longest + 1));
    return `${fence}\n${plain}\n${fence}`;
  }
  const mark = "`".repeat(longest + 1);
  // Markdown takes one space off each end of what has one at both.
  const pad = /^[ `]|`$/.test(plain) ? " " : "";
  return mark + pad + plain + pad + mark;
}

/** How a field's texts are written. */
const writes = (name: string): Write => (CODE_FIELD.test(name) ? code : prose);

/** `currentBehavior` as `Current behavior`; what is no such name stays. */
function title(name: string): string {
  const words = /^[a-z][A-Za-z0-9_]*$/.test(name)
    ? name
        .replace(
          /([a-z0-9])([A-Z])(?![A-Z])/g,
          (_, a, b) => `${a} ${b.toLowerCase()}`,
        )
        .replace(/_+/g, " ")
        .trim()
        .replace(/^./, (first) => first.toUpperCase())
    : name;
  return line(plainText(words).replace(/\s+/g, " "));
}

const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null;

/** The value as part of a line, or undefined when it needs rows of its own. */
function inline(value: unknown, write: Write): string | undefined {
  if (typeof value === "string") {
    const text = write(value);
    return text.includes("\n") ? undefined : text;
  }
  if (!isObject(value)) return value == null ? "_none_" : String(value);
  if (Object.keys(value).length === 0) return "_none_";
  // Ids, paths and the like, which no comma of their own confuses.
  return Array.isArray(value) &&
    value.every((item) => !isObject(item) && /^[^\s,]+$/.test(String(item)))
    ? value.map((each) => inline(each, write)).join(", ")
    : undefined;
}

/** `text` as a list item, its further lines indented to belong to it. */
const item = (marker: string, text: string): string =>
  marker + text.replace(/\n(?=[^\n])/g, `\n${" ".repeat(marker.length)}`);

function field([name, value]: Fields[number], depth: number): string {
  const write = writes(name);
  const text = inline(value, write);
  return `**${title(name)}:**${text === undefined ? `\n\n${block(value, depth + 1, write)}` : ` ${text}`}`;
}

const bullets = (fields: Fields, depth: number): string =>
  fields.map((entry) => item("- ", field(entry, depth))).join("\n");

/** One entry of a list: an object's first field leads, the others lie under it. */
function entry(value: unknown, depth: number, write: Write): string {
  if (!isObject(value) || Array.isArray(value))
    return block(value, depth + 1, write);
  const [first, ...rest]: Fields = Object.entries(value);
  if (first === undefined) return "_none_";
  return [field(first, depth), bullets(rest, depth)].filter(Boolean).join("\n");
}

/** A value on rows of its own, in a list or under a field's name. */
function block(value: unknown, depth: number, write: Write): string {
  if (typeof value === "string") return write(value);
  if (!isObject(value) || Object.keys(value).length === 0)
    return inline(value, write) ?? "";
  if (depth > DEPTH) return line(plainText(JSON.stringify(value)));
  if (!Array.isArray(value)) return bullets(Object.entries(value), depth);
  if (!value.some(isObject))
    return value
      .map((each) => item("- ", block(each, depth, write)))
      .join("\n");
  return value
    .map((each, index) => item(`${index + 1}. `, entry(each, depth, write)))
    .join("\n\n");
}

/** An object's fields under headings, one level further down for each object in it. */
function sections(value: object, level: number): string {
  return Object.entries(value)
    .map(([name, field]) => {
      const nested =
        isObject(field) &&
        !Array.isArray(field) &&
        level < 4 &&
        Object.values(field).some((each) => inline(each, prose) === undefined);
      return `${"#".repeat(level)} ${title(name)}\n\n${nested ? sections(field, level + 1) : block(field, 0, writes(name))}`;
    })
    .join("\n\n");
}

/**
 * A JSON object or array as the Markdown of a written reply: a heading for
 * each field, and paragraphs and lists under it. All of it is there. Undefined
 * for an empty one and for what is neither.
 */
export function writtenValue(value: unknown): string | undefined {
  if (!isObject(value) || Object.keys(value).length === 0) return undefined;
  try {
    return Array.isArray(value) ? block(value, 0, prose) : sections(value, 2);
  } catch {
    // Nested deeper than the stack goes.
    return undefined;
  }
}

/** The same for a reply that is nothing but such JSON. */
export function writtenJson(text: string): string | undefined {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try {
    return writtenValue(JSON.parse(text));
  } catch {
    return undefined;
  }
}
