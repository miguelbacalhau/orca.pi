import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  initTheme,
  type KeybindingsManager,
  type Theme,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
  type EditorTheme,
  stripTerminalSequences,
  type TUI,
  TUI_KEYBINDINGS,
  KeybindingsManager as TuiKeybindingsManager,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  createInsertMode,
  registerMode,
  unregisterMode,
  withoutNotes,
} from "../../../src/core/modal/api.ts";
import type { EditorFactory } from "../../../src/core/modal/editor.ts";
import wireModal from "../../../src/core/modal/index.ts";
import { modalRegistry } from "../../../src/core/modal/registry.ts";
import wireDiscuss from "../../../src/modes/discuss/index.ts";
import { objectiveRenderers } from "../../../src/workflows/orca/renderers.ts";
import { type PiSession, startPi } from "../../session/fixture.ts";

const ENTER = "\r";
const ESC = "\x1b";
const NOTE = "Discuss only: talk this through and make no code changes.";

let root: string;
let pi: PiSession;
beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "discuss-")));
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd);
  pi = await startPi({
    cwd,
    mode: "tui",
    wire: (api) => {
      wireDiscuss(api);
      wireModal(api);
    },
  });
});
afterEach(async () => {
  expect(pi.errors).toEqual([]);
  await pi.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Pi's session behind the editor the extension installed last. */
function terminal() {
  const factory = pi.ui.setEditorComponent.mock.lastCall?.[0] as EditorFactory;
  const editor = factory(
    {
      requestRender: () => {},
      terminal: { rows: 30, columns: 80, write: () => {} },
      children: [],
      showOverlay: () => ({ hide: () => {} }),
    } as unknown as TUI,
    { borderColor: (text: string) => text } as unknown as EditorTheme,
    new TuiKeybindingsManager({
      ...TUI_KEYBINDINGS,
      "app.interrupt": { defaultKeys: "escape", description: "" },
    }) as unknown as KeybindingsManager,
  );
  let running: Promise<unknown> | undefined;
  editor.onSubmit = (text) => {
    running = pi.session.isStreaming
      ? pi.session.steer(text)
      : pi.session.prompt(text);
  };
  return async (...keys: string[]) => {
    for (const key of keys) editor.handleInput(key);
    await running;
  };
}
/** The user messages the model has. */
const heard = () =>
  (
    JSON.parse(pi.requests.at(-1) ?? "[]") as {
      role: string;
      content: { text: string }[];
    }[]
  ).flatMap((m) => (m.role === "user" ? m.content.map((c) => c.text) : []));

it("asks the model under each message sent from it, steering too, over a reload", async () => {
  let type = terminal();
  const ok = fauxAssistantMessage("ok");
  pi.script(
    async () => {
      await type("d", ..."two", ENTER);
      return ok;
    },
    ok,
    ok,
    ok,
  );
  await type("d", ..."one", ENTER);
  await pi.session.waitForIdle();
  await type(ESC, "i", ..."three", ENTER);
  await pi.session.reload();
  type = terminal();
  await type("d", ..."dd", ENTER);
  expect(heard()).toEqual([
    `one\n\n${NOTE}`,
    `two\n\n${NOTE}`,
    "three",
    `dd\n\n${NOTE}`,
  ]);
});

it("leads each message with a chip, which names the mode in the note's place, in Pi's chat and in an objective's room", () => {
  initTheme("dark");
  terminal();
  // As the editor's own start in a terminal leaves them.
  const registry = modalRegistry();
  const plain = (text: string) => text;
  registry.theme = {
    fg: (_color: string, text: string) => text,
    ...{ bold: plain, inverse: plain, style: plain },
  } as unknown as Theme;
  if (!registry.modes.has("insert")) registerMode(createInsertMode());
  for (const transformers of [
    pi.session.extensionRunner.getMarkdownTransformers(),
    objectiveRenderers().user,
  ]) {
    const rows = (text: string) =>
      new UserMessageComponent(text, undefined, 1, transformers)
        .render(40)
        .map((row) => stripTerminalSequences(row).trim())
        // The message's own padding.
        .slice(1, -1);
    // Always one empty row, whatever the message starts with.
    expect(rows(`Why?\n\n${NOTE}`)).toEqual(["DISCUSS  user", "", "Why?"]);
    expect(rows("Why?\nAnd how?")).toEqual([
      "INSERT  user",
      "",
      "Why?",
      "And how?",
    ]);
    expect(rows("3 of them")).toEqual(["INSERT  user", "", "3 of them"]);
    expect(rows("- a\n- b")).toEqual(["INSERT  user", "", "- a", "- b"]);
    expect(rows("2. b")).toEqual(["INSERT  user", "", "2. b"]);
    expect(rows("---")[0]).toBe("INSERT  user");
    expect(rows("Why?\n---\nmore").slice(0, 3)).toEqual([
      "INSERT  user",
      "",
      "Why?",
    ]);
    expect(rows("```\nx\n```").slice(0, 3)).toEqual([
      "INSERT  user",
      "",
      "```",
    ]);
    // And none with nothing under it.
    expect(rows(`\n\n${NOTE}`)).toEqual(["DISCUSS  user"]);
  }
});

it("has its note known in a session without a terminal, which the hub's rooms send to", async () => {
  unregisterMode("discuss");
  expect(withoutNotes(`Why?\n\n${NOTE}`)).toContain(NOTE);
  const hosted = await startPi({
    cwd: path.join(root, "project"),
    mode: "rpc",
    wire: wireDiscuss,
  });
  try {
    expect(withoutNotes(`Why?\n\n${NOTE}`)).toBe("Why?");
  } finally {
    await hosted.dispose();
  }
});
