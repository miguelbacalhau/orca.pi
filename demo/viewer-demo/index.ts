import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
  enterRoom,
  type Presentation,
  type Presents,
  presentInHub,
  type Room,
  renderRoom,
  viewerChanged,
} from "../../src/core/modal/api.ts";
import modal from "../../src/core/modal/index.ts";

/**
 * The document beside the chat, by hand: `/viewer-demo plan` offers a new
 * plan, `spec` the spec, `none` nothing, `fill` writes chat rows to wrap, and
 * `room` goes into a room with a plan of its own, where the same do the same. In normal mode `p` and `s` open them, `j`/`k`
 * and `J`/`K` scroll, `esc` closes; the wheel scrolls whatever it is over.
 *
 * It wires the modal substrate itself: what a conversation has to read is
 * the substrate's own state, which a second extension would not share.
 */

const LINE = "probe:line";

const phases = (plan: number) =>
  Array.from(
    { length: 40 },
    (_, i) =>
      `${i + 1}. **Phase ${i + 1}** of plan ${plan}: do the thing numbered ${i + 1}, then check that it holds.`,
  ).join("\n");

/** What one conversation has to read, and what of it is offered. */
function source(name: string) {
  let plan = 0;
  let offered: "plan" | "spec" | undefined;
  const made = {
    plan: (): Presentation => ({
      id: `${name}-plan-${plan}`,
      title: `Plan for the viewer (${name})`,
      text: `# Proposal ${plan}\n\nA long paragraph that has to wrap inside the column and never leak into the chat on its left.\n\n${phases(plan)}\n\nEND OF PLAN\n`,
      status: `proposal ${plan} · waits for your answer`,
    }),
    spec: (): Presentation => ({
      id: `${name}-spec`,
      title: `Spec of the viewer (${name})`,
      text: `# Spec\n\n## Outcome\n\nA document beside the chat, as of plan ${plan}.\n\n## Requirements\n\n- R1: it never takes the input.\n- R2: \`esc\` closes it.\n`,
      status: "spec",
    }),
  };
  const presents: Presents = {
    keys: { p: "plan", s: "spec" },
    offered: () => (offered ? made[offered]() : undefined),
    byKey: (key) =>
      key === "s"
        ? made.spec()
        : plan > 0
          ? made.plan()
          : "It has no plan yet: /viewer-demo plan makes one",
  };
  return {
    presents,
    offer(what: "plan" | "spec" | undefined) {
      if (what === "plan") plan++;
      offered = what;
      viewerChanged();
    },
  };
}

export default function viewerDemo(pi: ExtensionAPI): void {
  const hub = source("hub");
  const inRoom = source("room");
  const said: string[] = [];
  const room: Room = {
    id: "viewer-demo",
    input: { draft: "", history: [] },
    place: { cwd: process.cwd() },
    autocomplete: {
      getSuggestions: async () => null,
      applyCompletion: (
        lines: string[],
        cursorLine: number,
        cursorCol: number,
      ) => ({ lines, cursorLine, cursorCol }),
    } as unknown as Room["autocomplete"],
    send(text) {
      said.push(`you: ${text}`);
      // A room gets a command-line command of Pi's as the line it is.
      const what = text.trim().replace(/^\/viewer-demo\s+/, "");
      if (what === "plan" || what === "spec") inRoom.offer(what);
      else if (what === "none") inRoom.offer(undefined);
      renderRoom();
      return undefined;
    },
    act: () => undefined,
    statuses: new Map(),
    presents: inRoom.presents,
    render: (width, height) => {
      const rows = [
        "A ROOM: another conversation over Pi's chat. esc in normal mode goes out.",
        ...said,
      ].map((row) => row.slice(0, width));
      return rows.slice(-height);
    },
    scroll() {},
    say(_level, text) {
      said.push(text);
    },
  };
  pi.registerEntryRenderer<{ text: string }>(
    LINE,
    (entry) => new Text(entry.data?.text ?? "", 1, 0),
  );
  pi.on("session_start", () => presentInHub(hub.presents));
  pi.on("session_shutdown", () => presentInHub(undefined));
  modal(pi);
  pi.registerCommand("viewer-demo", {
    description:
      "The document beside the chat: plan | spec | none | fill | room",
    handler: async (args) => {
      const what = args.trim();
      if (what === "plan" || what === "spec") hub.offer(what);
      else if (what === "none") hub.offer(undefined);
      else if (what === "room") {
        enterRoom(room);
        inRoom.offer("plan");
      } else if (what === "fill")
        for (let i = 1; i <= 30; i++)
          pi.appendEntry(LINE, {
            text: `chat row ${i}: the quick brown fox jumps over the lazy dog and keeps running along the whole width of the terminal until it has to wrap, marker-${i}-END`,
          });
    },
  });
}
