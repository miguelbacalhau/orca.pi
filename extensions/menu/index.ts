import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Library extension: registers nothing. Its value is the `openMenu`,
 * `getSetting`, and `setSetting` API in `api.ts`, which sibling extensions
 * import via `"../menu/api.ts"`.
 */
export default function menuExtension(_pi: ExtensionAPI): void {
  // no-op by design
}
