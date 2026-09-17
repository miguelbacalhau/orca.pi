import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createFooter } from "./component.ts";

/** Install against each replacement session's live context. */
export default function footerExtension(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.setFooter((tui, theme, data) =>
      createFooter(ctx, theme, data, () => pi.getThinkingLevel(), tui),
    );
  });
}
