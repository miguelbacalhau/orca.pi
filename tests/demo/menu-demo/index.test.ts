import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import menuDemoExtension from "../../../demo/menu-demo/index.ts";

type Handler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

/** The single command the demo registers, plus the notifications it emits. */
function registerDemo(): { name: string; handler: Handler } {
  const registered: Array<{ name: string; handler: Handler }> = [];
  const pi = {
    registerCommand: (name: string, options: { handler: Handler }) => {
      registered.push({ name, handler: options.handler });
    },
  } as unknown as ExtensionAPI;

  menuDemoExtension(pi);

  expect(registered).toHaveLength(1);
  return registered[0];
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "menu-demo-"));
  tempDirs.push(dir);
  return dir;
}

/**
 * A context whose `ui.custom` resolves straight to `outcome` — the demo's own
 * control flow is under test, not the menu component, which has its own tests.
 */
function makeContext(
  cwd: string,
  outcome: unknown,
): { ctx: ExtensionCommandContext; notifications: string[] } {
  const notifications: string[] = [];
  const ctx = {
    cwd,
    mode: "tui",
    ui: {
      notify: (message: string) => {
        notifications.push(message);
      },
      custom: async () => outcome,
    },
  } as unknown as ExtensionCommandContext;
  return { ctx, notifications };
}

/** The final transcript — every notify re-sends the whole accumulated block. */
function transcript(notifications: string[]): string {
  return notifications[notifications.length - 1] ?? "";
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("menu-demo extension entry", () => {
  it("registers exactly the menu-demo command with a handler", () => {
    const { name, handler } = registerDemo();

    expect(name).toBe("menu-demo");
    expect(typeof handler).toBe("function");
  });
});

describe("menu-demo command handler", () => {
  it("walks defaults, the menu, and the programmatic round-trip", async () => {
    const cwd = makeTempDir();
    const { ctx, notifications } = makeContext(cwd, { kind: "closed" });

    await registerDemo().handler("", ctx);

    expect(transcript(notifications)).toContain(
      "values before the menu: sound=off theme=system",
    );
    expect(transcript(notifications)).toContain(
      "menu closed (ESC — nothing to confirm)",
    );
    expect(transcript(notifications)).toContain(
      "setSetting sound=on; getSetting reads back: on",
    );
    expect(
      fs.readFileSync(
        path.join(cwd, ".pi", "settings", "menu-demo.json"),
        "utf8",
      ),
    ).toBe(`${JSON.stringify({ sound: "on" }, null, 2)}\n`);
  });

  it("reports a menu rejection and the failing round-trip without throwing", async () => {
    const cwd = makeTempDir();
    // `.pi` as a file makes every settings write fail (ENOTDIR on mkdir),
    // which is what a real persistence failure looks like to the demo.
    fs.writeFileSync(path.join(cwd, ".pi"), "not a directory", "utf8");
    const error = new Error("EACCES: permission denied");
    const { ctx, notifications } = makeContext(cwd, { kind: "error", error });

    await expect(registerDemo().handler("", ctx)).resolves.toBeUndefined();

    expect(transcript(notifications)).toContain(
      "menu rejected: EACCES: permission denied",
    );
    expect(transcript(notifications)).toContain(
      "programmatic round-trip failed",
    );
    expect(transcript(notifications)).toContain(
      "/menu-demo done — inspect .pi/settings/menu-demo.json",
    );
  });

  it("reports an unreadable settings file instead of aborting the walk", async () => {
    const cwd = makeTempDir();
    // A directory where the settings file belongs: unlike a missing or
    // unparseable file, this read failure propagates out of `readSettings`,
    // so it exercises the very first step, before anything is reported.
    fs.mkdirSync(path.join(cwd, ".pi", "settings", "menu-demo.json"), {
      recursive: true,
    });
    const { ctx, notifications } = makeContext(cwd, { kind: "closed" });

    await expect(registerDemo().handler("", ctx)).resolves.toBeUndefined();

    expect(transcript(notifications)).toContain(
      "values before the menu failed",
    );
    // `openMenu` reads the same unreadable file before opening the component,
    // so it rejects here too — reported without calling it a write failure.
    expect(transcript(notifications)).toContain("menu rejected: EISDIR");
    expect(transcript(notifications)).not.toContain("write failure");
    expect(transcript(notifications)).toContain(
      "programmatic round-trip failed",
    );
    expect(transcript(notifications)).toContain(
      "/menu-demo done — inspect .pi/settings/menu-demo.json",
    );
  });
});
