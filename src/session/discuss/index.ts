import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { defineCommand, noArgs } from "../../core/command/api.ts";
import { setStatusColor } from "../../core/footer/api.ts";
import { registerSlashAlias } from "../../core/modal/api.ts";
import { DISCUSS_NOTE, hideDiscussNote } from "./api.ts";

/** The entry of Pi's session that holds the switch: the last one counts. */
const STATE = "discuss:state";

/**
 * Session module of the orca.pi extension: `/discuss`, a switch that puts
 * `DISCUSS_NOTE` under each message the user sends. It blocks nothing. A line
 * that starts with `/`, a skill or a prompt template here, means what it says
 * and goes without, and so does what an extension sends.
 */
export default function discussExtension(pi: ExtensionAPI): void {
  let on = false;
  const show = (ctx: ExtensionContext) =>
    ctx.ui.setStatus("discuss", on ? "◆ discussing" : undefined);
  const turn = (next: boolean, ctx: ExtensionContext) => {
    on = next;
    pi.appendEntry(STATE, { on });
    show(ctx);
    ctx.ui.notify(
      on
        ? "Discussing: each message asks the model for no code changes. /discuss off ends it."
        : "Not discussing.",
      "info",
    );
  };

  const command = defineCommand<ExtensionContext>({
    name: "discuss",
    description: "Ask the model to only discuss: /discuss [off]",
    help: (text, ctx, error) =>
      ctx.ui.notify(text, error === undefined ? "info" : "error"),
    bare: {
      description: "have each message ask the model for no code changes",
      run: (ctx) => turn(true, ctx),
    },
    verbs: {
      off: noArgs({
        usage: "",
        description: "send messages as they are again",
        run: (_rest, ctx) => turn(false, ctx),
      }),
    },
  });
  pi.registerCommand(command.name, command);
  registerSlashAlias(pi, {
    name: command.name,
    description: "Only discuss: :discuss [off]",
    verbs: { names: command.verbs },
  });
  setStatusColor("discuss", () => "warning");
  hideDiscussNote(pi);

  pi.on("session_start", (_event, ctx) => {
    const last = ctx.sessionManager
      .getEntries()
      .findLast((e) => e.type === "custom" && e.customType === STATE);
    on =
      last?.type === "custom" &&
      (last.data as { on?: boolean } | undefined)?.on === true;
    show(ctx);
  });
  pi.on("input", ({ text, source }) => {
    // One taken back from the queue has it already. A NUL starts what a hub
    // sends its session, which is no text of the user's.
    if (!on || source === "extension" || text.includes(DISCUSS_NOTE)) return;
    if (text.startsWith("/") || text.startsWith("\0")) return;
    return { action: "transform", text: `${text}\n\n${DISCUSS_NOTE}` };
  });
}
