import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  getSetting,
  type MenuDefinition,
  openMenu,
  setSetting,
} from "../../src/core/menu/api.ts";

const DEMO_MENU: MenuDefinition = {
  title: "Menu demo settings",
  file: "menu-demo",
  properties: [
    {
      key: "sound",
      label: "Sound",
      options: [
        { value: "on", label: "On", description: "audible" },
        { value: "off", label: "Off", description: "silent" },
      ],
      default: "off",
      description: "a two-option boolean property",
    },
    {
      key: "theme",
      label: "Theme",
      options: [
        { value: "light", label: "Light", description: "bright background" },
        { value: "dark", label: "Dark", description: "dim background" },
        { value: "system", label: "System", description: "follow the OS" },
      ],
      default: "system",
    },
  ],
};

interface DemoReporter {
  /** Shows the transcript so far plus what the user should do next. */
  step(instruction: string): void;
  /** Appends a result line that stays visible for the rest of the walk. */
  result(line: string): void;
}

/**
 * Reports progress through `ctx.ui.notify`.
 *
 * A notification replaces the previous one while it is still the last thing in
 * the chat, so a plain per-step `notify` would erase each result as soon as the
 * next step announced itself. Every message therefore re-sends the whole
 * transcript, which the TUI updates in place into one growing block.
 */
function createReporter(ctx: ExtensionCommandContext): DemoReporter {
  const results: string[] = [];
  const show = (instruction?: string): void => {
    const lines =
      instruction === undefined ? results : [...results, instruction];
    ctx.ui.notify(lines.join("\n"), "info");
  };
  return {
    step: (instruction) => {
      show(instruction);
    },
    result: (line) => {
      results.push(line);
      show();
    },
  };
}

/** The message of a thrown value, `Error` or not. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** "sound=off theme=system" — every declared key read back via `getSetting`. */
function currentValues(ctx: ExtensionCommandContext): string {
  return DEMO_MENU.properties
    .map((prop) => `${prop.key}=${getSetting(ctx.cwd, DEMO_MENU, prop.key)}`)
    .join(" ");
}

export default function menuDemoExtension(pi: ExtensionAPI): void {
  pi.registerCommand("menu-demo", {
    description:
      "Walk the menu API: stateful settings menu, save-per-change, getSetting/setSetting round-trip",
    handler: async (
      _args: string,
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const report = createReporter(ctx);

      // 1 — programmatic reads before the menu (defaults on a fresh file).
      // Reported like every other step rather than left to throw: a missing or
      // unparseable file reads as defaults, but a file that exists and cannot
      // be read propagates out of `readSettings`, and aborting here would end
      // the walk before the transcript said anything at all.
      try {
        report.result(`values before the menu: ${currentValues(ctx)}`);
      } catch (error) {
        report.result(`values before the menu failed: ${errorMessage(error)}`);
      }

      // 2 — the menu itself; every change persists the moment it happens.
      report.step(
        "Menu open — ←/→/space cycles the highlighted value, enter drills into the option list, ESC closes",
      );
      try {
        await openMenu(ctx, DEMO_MENU);
        report.result("menu closed (ESC — nothing to confirm)");
      } catch (error) {
        // Stage-neutral: `openMenu` reads the file before it opens the
        // component, so it rejects with a read failure just as readily as with
        // the write failure of an in-menu change.
        report.result(`menu rejected: ${errorMessage(error)}`);
      }

      // 3 and 4 both touch the settings file, so whatever broke persistence
      // for the menu breaks them too. Reporting that into the transcript keeps
      // the walk finishing on screen instead of ending in an unhandled error
      // one step after the rejection was reported as handled.
      try {
        // 3 — the in-menu changes are visible to a fresh programmatic read.
        report.result(`values after the menu: ${currentValues(ctx)}`);

        // 4 — UI-free round-trip: flip the boolean and read it straight back.
        const flipped =
          getSetting(ctx.cwd, DEMO_MENU, "sound") === "on" ? "off" : "on";
        setSetting(ctx.cwd, DEMO_MENU, "sound", flipped);
        report.result(
          `setSetting sound=${flipped}; getSetting reads back: ${getSetting(ctx.cwd, DEMO_MENU, "sound")}`,
        );
      } catch (error) {
        report.result(`programmatic round-trip failed: ${errorMessage(error)}`);
      }

      report.step(
        "/menu-demo done — inspect .pi/settings/menu-demo.json, rerun to see values survive",
      );
    },
  });
}
