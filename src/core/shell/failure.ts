import { atWords } from "../layout/api.ts";

/** The most characters of a failure in words of the tool's own. */
const SAID = 160;

/** What Pi's file tools say when they fail, in the words of a row that names the file already. */
const KNOWN: readonly [RegExp, (match: RegExpExecArray) => string][] = [
  [/^Operation aborted/, () => "stopped"],
  [
    /^Could not find .*\bin .*must match exactly/s,
    () => "the text to replace is not there",
  ],
  // As Claude Code's edit says it.
  [/\bString to replace not found\b/, () => "the text to replace is not there"],
  [
    /^Found (\d+) occurrences of /,
    ([, times]) => `the text to replace is there ${times} times`,
  ],
  [/^No changes made to /, () => "it would change nothing"],
  [/\bENOENT\b/, () => "there is no such file"],
  [/\bEACCES\b|\bEPERM\b/, () => "it is not allowed"],
  [/\bEISDIR\b/, () => "it is a directory"],
  [
    /^Offset (\d+) is beyond end of file \((\d+) lines total\)/,
    ([, , lines]) => `the file has only ${lines} lines`,
  ],
];

/** Why a call failed, in a few words, from what its tool said; nothing where it said nothing. */
export function whyFailed(text: string): string[] {
  const said = text.trim();
  for (const [known, says] of KNOWN) {
    const match = known.exec(said);
    if (match) return [says(match)];
  }
  const [first = ""] = said.split("\n");
  return first ? [atWords(first, SAID)] : [];
}
