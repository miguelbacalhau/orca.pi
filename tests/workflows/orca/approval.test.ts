import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  ORCA_DOCUMENT,
  registerDocuments,
  renderDocument,
} from "../../../src/workflows/orca/approval.ts";
import { approvalSummary } from "../../../src/workflows/orca/objective-planning.ts";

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
    const head = (source?: "orca" | "objective" | "health") =>
      renderDocument(
        theme,
        { title: "Plan", summary: "Body", ...(source ? { source } : {}) },
        false,
      ).render(80)[0];
    expect(head("objective")).toContain("OBJECTIVE");
    expect(head("orca")).toContain("ORCA");
    expect(head("orca")).not.toContain("OBJECTIVE");
    // A question of the setup, and one asked before health had its chip.
    expect(head("health")).toContain("HEALTH");
    expect(head("health")).not.toContain("ORCA");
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
    for (const source of ["elsewhere", ["health"], { toString: null }, 1])
      expect(
        render(
          { data: { title: "Plan", summary: "Body", source } },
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
