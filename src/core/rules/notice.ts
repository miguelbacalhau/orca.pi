import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import {
  isNoticeData,
  type NoticeData,
  type RowSource,
  renderList,
} from "../notice/api.ts";
import { TOOL_COLOR } from "../theme/api.ts";
import type { Match } from "./render.ts";

const RULES: RowSource = { name: "Rule", color: TOOL_COLOR };
const RULES_NOTICE = "rules:notice";

/** Registers how the line about attached rules draws. */
export function registerRulesRenderer(
  pi: Pick<ExtensionAPI, "registerEntryRenderer">,
): void {
  pi.registerEntryRenderer<NoticeData>(
    RULES_NOTICE,
    ({ data }, { expanded }, theme): Component | undefined =>
      isNoticeData(data)
        ? renderList(
            theme,
            RULES,
            data.text.split("\n").map((line) => {
              const [text = "", ...glob] = line.split(" · ");
              return { text, details: [glob.join(" · ")] };
            }),
            "rules",
            expanded,
          )
        : undefined,
  );
}

/** A rule's path below its `.claude/rules/`. */
const ruleName = (path: string) => path.split("/.claude/rules/").at(-1) ?? path;

/**
 * Leaves a line in the chat for the rules a tool result brought in: each
 * one's name and the glob that matched. Not `announce`: it is no outcome to
 * tell someone whose chat is covered.
 */
export function announceRules(pi: ExtensionAPI, matches: Match[]): void {
  pi.appendEntry<NoticeData>(RULES_NOTICE, {
    level: "info",
    text: matches
      .map(({ rule, glob }) => `${ruleName(rule.path)} · ${glob}`)
      .join("\n"),
  });
}
