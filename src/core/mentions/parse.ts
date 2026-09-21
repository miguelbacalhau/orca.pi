/**
 * An `@` file reference, by the token rule of pi's completer
 * (`pi-tui/autocomplete.js`, `extractAtPrefix`): the `@` opens a token — it
 * starts the text or follows whitespace, a quote, or `=` — and the path is
 * either `"quoted"` or runs to the next whitespace or quote.
 */
const MENTION = /(?<![^\s"'=])@(?:"([^"]+)"|([^\s"]+))/g;

/** Whether `text` is a line pi dispatches as a `/` or `!` command. */
export function isCommandLine(text: string): boolean {
  const first = text.trimStart()[0];
  return first === "/" || first === "!";
}

/**
 * The paths `text` names with `@`, without the `@` and the quotes, in order
 * and de-duplicated. A `/` or `!` line names none: its `@` tokens are the
 * command's own arguments. Whether a token is a path at all — rather than
 * `@someone` or `@types/node` — is for the loader to find out.
 */
export function mentions(text: string): string[] {
  if (isCommandLine(text)) {
    return [];
  }
  const paths = new Set<string>();
  for (const match of text.matchAll(MENTION)) {
    const path = match[1] ?? match[2];
    if (path !== undefined) paths.add(path);
  }
  return [...paths];
}
