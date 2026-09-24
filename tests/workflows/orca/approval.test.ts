import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  approveDocument,
  createApprovalComponent,
} from "../../../src/workflows/orca/approval.ts";
import { approvalUI } from "./fixture.ts";

const plain = (text: string) => text;
const theme = {
  fg: (_color: string, text: string) => text,
  bold: plain,
  italic: plain,
  underline: plain,
  strikethrough: plain,
} as unknown as Theme;
const document = Array.from(
  { length: 200 },
  (_, i) => `- Requirement ${i + 1}`,
).join("\n");
function open(
  rows = 24,
  body = document,
  signal?: AbortSignal,
  details?: string,
) {
  const terminal = { rows };
  const done = vi.fn();
  const component = createApprovalComponent({
    tui: { terminal, requestRender() {} } as unknown as TUI,
    theme,
    title: "Approve feature breakdown",
    document: body,
    details,
    signal,
    done,
  });
  return { component, terminal, done };
}

describe("feature document approval", () => {
  it.each([
    [80, 24],
    [40, 12],
    [24, 8],
  ])("keeps controls visible at %i columns by %i rows", (width, rows) => {
    const { component, done } = open(rows);
    const first = component.render(width);
    expect(first.length).toBeLessThanOrEqual(rows - 2);
    expect(first.every((line) => visibleWidth(line) <= width)).toBe(true);
    expect(first.join("\n")).toContain("[Decline]");
    expect(first.join("\n")).toContain("Approve");
    expect(first[1].trimEnd()).toBe("- Requirement 1");
    expect(first.join("\n")).not.toContain("Requirement 200");
    component.handleInput?.("\u001b[F");
    const last = component.render(width);
    expect(last.length).toBeLessThanOrEqual(rows - 2);
    expect(last.join("\n")).toContain("Requirement 200");
    expect(last.join("\n")).toContain("[Decline]");
    expect(done).not.toHaveBeenCalled();
    component.dispose();
  });

  it("scrolls by line and page, wraps long lines, and clamps after resize", () => {
    const { component, terminal } = open(
      18,
      `${document}\n${"word ".repeat(100)}`,
    );
    const first = component.render(40).join("\n");
    component.handleInput?.("\u001b[6~");
    expect(component.render(40).join("\n")).not.toBe(first);
    component.handleInput?.("\u001b[5~");
    expect(component.render(40).join("\n")).toBe(first);
    component.handleInput?.("j");
    expect(component.render(40)[1]).toContain("Requirement 2");
    component.handleInput?.("k");
    expect(component.render(40).join("\n")).toBe(first);
    component.handleInput?.("\u001b[F");
    expect(component.render(40).join("\n")).toContain("word");
    terminal.rows = 10;
    const resized = component.render(24);
    expect(resized.length).toBeLessThanOrEqual(8);
    expect(resized.every((line) => visibleWidth(line) <= 24)).toBe(true);
    expect(resized.join("\n")).toContain("[Decline]");
    component.handleInput?.("\u001b[H");
    expect(component.render(24)[1]).toContain("Requirement 1");
    component.dispose();
  });

  it("requires explicit selection to approve and resolves only once", () => {
    const declined = open();
    declined.component.handleInput?.("\r");
    expect(declined.done).toHaveBeenCalledWith(false);
    const accepted = open();
    accepted.component.handleInput?.("\t");
    expect(accepted.component.render(80).join("\n")).toContain("[Approve]");
    accepted.component.handleInput?.("\r");
    accepted.component.handleInput?.("\u001b");
    expect(accepted.done).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("declines on escape, abort, or pre-aborted signals and removes listeners", () => {
    const escaped = open();
    escaped.component.handleInput?.("\u001b");
    expect(escaped.done).toHaveBeenCalledWith(false);
    const abort = new AbortController();
    const remove = vi.spyOn(abort.signal, "removeEventListener");
    const active = open(24, document, abort.signal);
    active.component.handleInput?.("\t");
    abort.abort();
    active.component.handleInput?.("\r");
    expect(active.done).toHaveBeenCalledExactlyOnceWith(false);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    const stopped = open(24, document, abort.signal);
    expect(stopped.done).toHaveBeenCalledExactlyOnceWith(false);
    const disposed = open(24, document, new AbortController().signal);
    disposed.component.dispose();
    disposed.component.handleInput?.("\r");
    expect(disposed.done).not.toHaveBeenCalled();
  });

  it("renders Markdown instead of raw source", () => {
    const { component } = open(24, "## Title\n\nSome **bold** text");
    const lines = component.render(80).join("\n");
    expect(lines).toContain("Title");
    expect(lines).toContain("Some bold text");
    expect(lines).not.toContain("**");
    expect(lines).not.toContain("##");
    component.dispose();
  });

  it("opens the full document from the summary and returns to the decision", () => {
    const { component, done } = open(24, "Short summary", undefined, document);
    expect(component.render(80).join("\n")).toContain(
      " Approve   Full document  [Decline]",
    );
    expect(component.render(80).join("\n")).not.toContain("Requirement 1");
    component.handleInput?.("\u001b[Z");
    component.handleInput?.("\r");
    const full = component.render(80).join("\n");
    expect(full).toContain("Requirement 1");
    expect(full).toContain("Esc back");
    component.handleInput?.("\u001b[F");
    expect(component.render(80).join("\n")).toContain("Requirement 200");
    component.handleInput?.("\u001b");
    expect(done).not.toHaveBeenCalled();
    expect(component.render(80).join("\n")).toContain("Short summary");
    component.handleInput?.("\u001b[Z");
    component.handleInput?.("\r");
    expect(done).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("opens a focused overlay and closes when cancellation arrives", async () => {
    const custom = vi.fn(approvalUI(() => {}));
    const ctx = { mode: "tui", ui: { custom } } as unknown as ExtensionContext;
    const abort = new AbortController();
    const pending = approveDocument(ctx, "Spec", document, {
      signal: abort.signal,
    });
    expect(custom).toHaveBeenCalledWith(expect.any(Function), {
      overlay: true,
      overlayOptions: { width: "100%", margin: 1 },
    });
    abort.abort();
    await expect(pending).resolves.toBe(false);
    await expect(
      approveDocument(ctx, "Spec", document, { signal: abort.signal }),
    ).resolves.toBe(false);
    expect(custom).toHaveBeenCalledOnce();
  });
});
