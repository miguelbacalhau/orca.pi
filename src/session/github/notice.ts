import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { announce, type NoticeLevel } from "../../core/notice/api.ts";

/** The entry type of `/git pr` outcomes in the transcript, voiced as git. */
export const GITHUB_NOTICE = "github:notice";

/** Records a lasting pull request outcome in the transcript. */
export function githubNotice(
  pi: ExtensionAPI,
  text: string,
  level: NoticeLevel = "info",
): void {
  announce(pi, GITHUB_NOTICE, text, level);
}
