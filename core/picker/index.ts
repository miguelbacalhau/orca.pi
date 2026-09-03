import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Library extension: registers nothing. Its value is the `pick()` API in
 * `api.ts`, which sibling extensions import via `"../picker/api.ts"`.
 */
export default function pickerExtension(_pi: ExtensionAPI): void {
  // no-op by design
}
