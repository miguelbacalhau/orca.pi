import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { endQuestions } from "../../../src/core/modal/api.ts";
import {
  approveDocument,
  decideDocument,
  ORCA_DOCUMENT,
  registerDocuments,
  renderDocument,
} from "../../../src/workflows/orca/approval.ts";
import { approvalSummary } from "../../../src/workflows/orca/objective-planning.ts";
import { answer, decline } from "./fixture.ts";

const plain = (text: string) => text;
const theme = {
  fg: (_color: string, text: string) => text,
  bold: plain,
  italic: plain,
  underline: plain,
  strikethrough: plain,
  inverse: plain,
  style: plain,
} as unknown as Theme;
const details = Array.from(
  { length: 50 },
  (_, i) => `- Requirement ${i + 1}`,
).join("\n");

function harness(select = answer()) {
  const appendEntry = vi.fn();
  const pi = { appendEntry } as unknown as ExtensionAPI;
  let expanded = false;
  const ui = {
    select: vi.fn(select),
    setStatus: vi.fn(),
    getToolsExpanded: () => expanded,
    setToolsExpanded: vi.fn((value: boolean) => {
      expanded = value;
    }),
  };
  const ctx = { mode: "tui", ui } as unknown as ExtensionContext;
  return { pi, ctx, ui, appendEntry };
}

describe("document entry", () => {
  it("hangs the Markdown under an Orca-chip title and fits the width", () => {
    const rows = renderDocument(
      theme,
      { title: "Approve and run Orca", summary: "## Title\n\nSome **bold**" },
      false,
    ).render(40);
    expect(rows[0]).toContain("ORCA");
    expect(rows[0]).toContain("Approve and run Orca");
    const text = rows.join("\n");
    expect(text).toContain("Some bold");
    expect(text).not.toContain("**");
    expect(text).not.toContain("##");
    expect(text).not.toContain("ctrl+o");
    expect(rows.every((row) => visibleWidth(row) <= 40)).toBe(true);
  });

  it("wears the OBJECTIVE chip for an objective's document, and ORCA otherwise", () => {
    const head = (source?: "orca" | "objective") =>
      renderDocument(
        theme,
        { title: "Plan", summary: "Body", ...(source ? { source } : {}) },
        false,
      ).render(80)[0];
    expect(head("objective")).toContain("OBJECTIVE");
    expect(head("orca")).toContain("ORCA");
    expect(head("orca")).not.toContain("OBJECTIVE");
  });

  it("renders an old entry without a source with the ORCA chip", () => {
    const registerEntryRenderer = vi.fn();
    registerDocuments({ registerEntryRenderer } as unknown as ExtensionAPI);
    const [, render] = registerEntryRenderer.mock.calls[0];
    const rows = render(
      { data: { title: "Install worktree provisioning", summary: "Body" } },
      { expanded: false },
      theme,
    ).render(80);
    expect(rows[0]).toContain("ORCA");
    expect(rows[0]).not.toContain("OBJECTIVE");
    expect(
      render(
        { data: { title: "Plan", summary: "Body", source: "elsewhere" } },
        { expanded: false },
        theme,
      ),
    ).toBeUndefined();
  });

  it("fits every row to widths below the chip's own", () => {
    for (const expanded of [false, true])
      for (let width = 0; width < 16; width++) {
        const rows = renderDocument(
          theme,
          {
            title: "Approve and run Orca",
            summary: "## Title\n\nSome **bold** text",
            details,
          },
          expanded,
        ).render(width);
        for (const row of rows)
          expect(visibleWidth(row)).toBeLessThanOrEqual(width);
      }
  });

  it("shows the summary collapsed and the full document expanded", () => {
    const data = { title: "Spec", summary: "Short summary", details };
    const collapsed = renderDocument(theme, data, false).render(80).join("\n");
    expect(collapsed).toContain("Short summary");
    expect(collapsed).toContain("ctrl+o expands the full document");
    expect(collapsed).not.toContain("Requirement 1");
    const expanded = renderDocument(theme, data, true).render(80).join("\n");
    expect(expanded).toContain("Requirement 50");
    expect(expanded).not.toContain("ctrl+o");
  });

  it("draws each title as the plain text it is, with no Markdown of one reaching the next", () => {
    const titles = [
      "Add `retry",
      "Drop the old` path and *more",
      "Keep a_b* and [x](y) <b> & ~~so~~",
      "Read ![i](u), [a][b], \\[x\\] and \\(y\\) | # $z$",
    ];
    const plan = {
      phases: titles.map((title, n) => ({ id: `P${n + 1}`, title })),
    } as never;
    const rows = renderDocument(
      theme,
      {
        title: "Plan",
        summary: approvalSummary({ plan }),
        details: "",
        question: "q1",
      },
      false,
    ).render(80);
    expect(rows.map((row) => row.trim()).filter(Boolean)).toEqual([
      "ORCA  Plan",
      ...titles.map((title, n) => `P${n + 1} ${title}`),
    ]);
  });
  it("shows what asks a question as its summary alone, with no word of the key", () => {
    const rows = renderDocument(
      theme,
      {
        title: "Plan for Two files",
        summary:
          "P1 Create a\nP2 Create b\n\nBuild it, or tell me what to change.\n",
        details,
        source: "objective",
        question: "q1",
      },
      false,
    ).render(80);
    expect(rows.map((row) => row.trimEnd())).toEqual([
      "  OBJECTIVE  Plan for Two files",
      "",
      "             P1 Create a",
      "             P2 Create b",
      "",
      "             Build it, or tell me what to change.",
    ]);
    // Any other document says how to read the rest of it.
    expect(
      renderDocument(theme, { title: "Spec", summary: "Short", details }, false)
        .render(80)
        .join("\n"),
    ).toContain("ctrl+o expands the full document");
  });

  it("registers a renderer that skips malformed data", () => {
    const registerEntryRenderer = vi.fn();
    registerDocuments({ registerEntryRenderer } as unknown as ExtensionAPI);
    const [type, render] = registerEntryRenderer.mock.calls[0];
    expect(type).toBe(ORCA_DOCUMENT);
    expect(render({ data: { title: 1 } }, { expanded: false }, theme)).toBe(
      undefined,
    );
    expect(
      render(
        { data: { title: "Spec", summary: "Body" } },
        { expanded: false },
        theme,
      ),
    ).toBeDefined();
  });
});

describe("approveDocument", () => {
  it("puts the document in the chat, then asks with decline selected first", async () => {
    const h = harness();
    await expect(
      approveDocument(h.pi, h.ctx, "Spec", "Summary", {
        details,
        labels: { accept: "Install", decline: "Decline", details: "Report" },
      }),
    ).resolves.toBe(true);
    expect(h.appendEntry).toHaveBeenNthCalledWith(1, ORCA_DOCUMENT, {
      title: "Spec",
      summary: "Summary",
      details,
    });
    expect(h.ui.select).toHaveBeenCalledWith(
      "Spec",
      ["Install", "Report", "Decline"],
      { signal: expect.any(AbortSignal) },
    );
    // The caller says what came of it; the document is the only record.
    expect(h.appendEntry).toHaveBeenCalledOnce();
  });

  it("asks its question in place of the title, which the document keeps", async () => {
    const h = harness();
    await approveDocument(h.pi, h.ctx, "Launch Orca run", "Summary", {
      question: "Launch this Orca run?",
    });
    expect(h.appendEntry).toHaveBeenCalledWith(ORCA_DOCUMENT, {
      title: "Launch Orca run",
      summary: "Summary",
    });
    expect(h.ui.select).toHaveBeenCalledWith(
      "Launch this Orca run?",
      ["Approve", "Decline"],
      { signal: expect.any(AbortSignal) },
    );
  });

  it("expands the entry for the full document and asks again", async () => {
    const choices = ["Full document", "Full document", "Decline"];
    const h = harness(answer(() => choices.shift()));
    await expect(
      approveDocument(h.pi, h.ctx, "Spec", "Summary", { details }),
    ).resolves.toBe(false);
    expect(h.ui.select).toHaveBeenCalledTimes(3);
    expect(h.ui.setToolsExpanded.mock.calls).toEqual([[true], [false]]);
    expect(h.appendEntry.mock.calls.map(([type]) => type)).toEqual([
      ORCA_DOCUMENT,
    ]);
  });

  it("leaves one quiet line for a decline only when asked to", async () => {
    const h = harness(decline);
    await approveDocument(h.pi, h.ctx, "Spec", "Summary", {
      recordDecline: true,
    });
    expect(h.appendEntry).toHaveBeenLastCalledWith("orca:notice", {
      level: "quiet",
      text: "Declined: Spec",
    });
    const approving = harness();
    await approveDocument(approving.pi, approving.ctx, "Spec", "Summary", {
      recordDecline: true,
    });
    expect(approving.appendEntry).toHaveBeenCalledOnce();
  });

  it("offers no full document without details", async () => {
    const h = harness(decline);
    await approveDocument(
      h.pi,
      h.ctx,
      "Dismiss broken Orca run",
      "Dismiss it?",
    );
    expect(h.ui.select).toHaveBeenCalledWith(
      "Dismiss broken Orca run",
      ["Approve", "Decline"],
      { signal: expect.any(AbortSignal) },
    );
  });

  it("keeps the document in the chat over RPC too, and sends it with the question", async () => {
    const h = harness(answer(() => "Decline"));
    const ctx = { ...h.ctx, mode: "rpc" } as unknown as ExtensionContext;
    await expect(
      approveDocument(h.pi, ctx, "Spec", "Summary", {
        details,
        recordDecline: true,
      }),
    ).resolves.toBe(false);
    expect(h.appendEntry.mock.calls).toEqual([
      [ORCA_DOCUMENT, { title: "Spec", summary: "Summary", details }],
      ["orca:notice", { level: "quiet", text: "Declined: Spec" }],
    ]);
    expect(JSON.parse(h.ui.setStatus.mock.calls[0][1])).toMatchObject({
      kind: "approval",
      message: "Summary",
      document: { title: "Spec", text: details },
      choices: [{ label: "Approve" }, { label: "Decline" }],
      default: "Decline",
    });
  });

  it("records no decline when the session ends under a question over RPC", async () => {
    const h = harness(answer(() => new Promise(() => {})));
    const ctx = {
      ...h.ctx,
      mode: "rpc",
      hasUI: true,
    } as unknown as ExtensionContext;
    const pending = approveDocument(h.pi, ctx, "Spec", "Summary", {
      recordDecline: true,
    });
    endQuestions(ctx);
    await expect(pending).resolves.toBe(false);
    // Nor is a document put up that nobody can decide on.
    await expect(approveDocument(h.pi, ctx, "Spec", "Summary")).resolves.toBe(
      false,
    );
    expect(h.appendEntry).toHaveBeenCalledOnce();
  });

  it("offers several accepts first and resolves to the one chosen", async () => {
    const h = harness(answer((_title, labels) => labels[1]));
    const options = { accepts: ["Both", "Only A"], details };
    await expect(
      decideDocument(h.pi, h.ctx, "Files", "Summary", options),
    ).resolves.toBe("Only A");
    expect(h.ui.select.mock.calls[0][1]).toEqual([
      "Both",
      "Only A",
      "Full document",
      "Decline",
    ]);
    const declined = harness(decline);
    await expect(
      decideDocument(declined.pi, declined.ctx, "Files", "Summary", options),
    ).resolves.toBeUndefined();
    // Over RPC pi's selector asks, the full document in its title and the
    // choice that is safe first.
    const rpc = harness(answer(() => "Both"));
    const ctx = { ...rpc.ctx, mode: "rpc" } as unknown as ExtensionContext;
    await expect(
      decideDocument(rpc.pi, ctx, "Files", "Summary", options),
    ).resolves.toBe("Both");
    expect(rpc.ui.select).toHaveBeenCalledWith(
      `Files\n\n${details}`,
      ["Decline", "Both", "Only A"],
      { signal: expect.any(AbortSignal) },
    );
  });
});
