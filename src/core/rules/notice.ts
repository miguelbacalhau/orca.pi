import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type NoticeData,
  type NoticeSource,
  registerNotices,
} from "../notice/api.ts";
import { GUIDANCE_COLOR } from "../theme/api.ts";
import type { Match } from "./render.ts";

const RULES: NoticeSource = { name: "rules", color: GUIDANCE_COLOR };
const RULES_NOTICE = "rules:notice";

/** Registers how the line about attached rules draws. */
export function registerRulesRenderer(
  pi: Pick<ExtensionAPI, "registerEntryRenderer">,
): void {
  registerNotices(pi, RULES_NOTICE, RULES);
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
