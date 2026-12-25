import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createReadToolDefinition,
  type ExtensionAPI,
  initTheme,
  SkillInvocationMessageComponent,
  type Theme,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { type CallGroups, ReplyCalls } from "../../../src/core/shell/api.ts";
import { skillReadRenderers } from "../../../src/core/skills/api.ts";
import skillsExtension from "../../../src/core/skills/index.ts";
import { readsFile } from "../../../src/core/skills/render.ts";
import { plain, theme as plainTheme } from "../conversation/fixture.ts";

/** The fixture's, with what a chip in a hue of its own draws through. */
const theme = Object.assign(Object.create(plainTheme), {
  style: (text: string) => text,
  inverse: (text: string) => text,
}) as Theme;

let dir: string;
let repo: string;
const skill = (...at: string[]) => {
  const to = path.join(dir, ...at);
  fs.mkdirSync(to, { recursive: true });
  fs.writeFileSync(path.join(to, "SKILL.md"), "---\ndescription: d\n---\n");
  return to;
};

beforeAll(() => initTheme("dark"));
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-skills-"));
  repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  vi.stubEnv("HOME", path.join(dir, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function discover(cwd: string, trusted = true, mode = "rpc") {
  const handlers = new Map<string, (event: object, ctx: object) => unknown>();
  skillsExtension({
    registerToolRenderer: () => {},
    on: (event: string, handler: never) => handlers.set(event, handler),
  } as unknown as ExtensionAPI);
  return handlers.get("resources_discover")?.(
    { type: "resources_discover", cwd, reason: "startup" },
    { mode, isProjectTrusted: () => trusted, ui: { theme } },
  );
}

describe("Claude Code's skills", () => {
  it("offers the user's and the project's, from the top level down to cwd", () => {
    const mine = skill("home", ".claude", "skills", "mine");
    skill("home", ".claude", "skills", "synced", "id", "docx");
    skill(".claude", "skills", "above");
    const trk = skill("repo", ".claude", "skills", "trk");
    const inner = skill("repo", "pkg", ".claude", "skills", "inner");
    fs.mkdirSync(path.join(repo, ".claude", "skills", "empty"));
    const cwd = path.join(repo, "pkg");
    expect(discover(cwd)).toEqual({ skillPaths: [mine, trk, inner] });
    expect(discover(cwd, false)).toEqual({ skillPaths: [mine] });
  });

  it("offers none where there are none", () => {
    expect(discover(repo)).toEqual({ skillPaths: [] });
  });
});

describe("the SKILL chip", () => {
  /** A read's row as Pi's chat draws it. */
  const row = (
    definition: unknown,
    args: { path: string },
    { result = true, expanded = false, isError = false, partial = false } = {},
  ) => {
    const component = new ToolExecutionComponent(
      "read",
      "1",
      args,
      {},
      definition as never,
      { requestRender: () => {} } as never,
      "/r",
    );
    component.setExpanded(expanded);
    if (result)
      component.updateResult(
        { content: [{ type: "text", text: "the body" }], isError },
        partial,
      );
    return component;
  };
  const read = () => skillReadRenderers(createReadToolDefinition("/r"));
  const draw = (
    ...args: Parameters<typeof row> extends [unknown, ...infer R] ? R : never
  ) => plain(row(read(), ...args).render(60)).map((line) => line.trimEnd());

  it("leads a read that loads a skill, on one line and no other", () => {
    const args = { path: ".claude/skills/trk/SKILL.md" };
    const line = ["", "  SKILL  trk"];
    expect(draw(args)).toEqual(line);
    expect(draw(args, { result: false })).toEqual(line);
    expect(draw(args, { partial: true })).toEqual(line);
    // Opened or failed, in a box with what Pi shows of the result.
    const open = ["", "", "  SKILL  trk", "", " the body", ""];
    expect(draw(args, { expanded: true })).toEqual(open);
    expect(draw(args, { isError: true })).toEqual(open);
    expect(draw(args, { expanded: true, result: false })).toEqual([
      "",
      "",
      "  SKILL  trk",
      "",
    ]);
    expect(draw({ path: "notes.md" }).join("\n")).toContain("read notes.md");
    for (const width of [1, 2, 5, 9])
      for (const drawn of row(read(), args).render(width))
        expect(visibleWidth(drawn)).toBeLessThanOrEqual(width);
    // A long name is cut, not wrapped: the row stays one.
    const long = { path: ".claude/skills/review-pull-request/SKILL.md" };
    expect(draw(long)).toEqual(["", "  SKILL  review-pull-request"]);
    for (const width of [9, 16, 24]) {
      const rows = row(read(), long).render(width);
      expect(rows).toHaveLength(2);
      expect(visibleWidth(rows[1] ?? "")).toBeLessThanOrEqual(width);
    }
    expect(plain(row(read(), long).render(24))[1]).toMatch(
      /SKILL {2}review-pu.*…/,
    );
  });

  it("keeps a skill's name on one row whatever its directory is called", () => {
    const rows = row(read(), { path: "a/foo\nbar/SKILL.md" }).render(60);
    expect(plain(rows).map((line) => line.trimEnd())).toEqual([
      "",
      "  SKILL  foo bar",
    ]);
  });

  it("leaves another extension's read rows to it, clicks included", () => {
    const clicks: number[] = [];
    const theirs = (self: boolean) => ({
      ...createReadToolDefinition("/r"),
      ...(self ? { renderShell: "self" as const } : {}),
      renderCall: () => ({ render: () => ["their call"], invalidate() {} }),
      renderResult: () => ({
        render: () => ["their result", "second"],
        invalidate() {},
        handleMouse: (event: { y: number }) => {
          clicks.push(event.y);
          return { handled: true };
        },
      }),
    });
    const click = (component: ToolExecutionComponent, y: number) =>
      component.handleMouse({
        type: "click",
        button: "left",
        x: 3,
        y,
        screenX: 3,
        screenY: y,
        width: 60,
        height: 9,
        shift: false,
        alt: false,
        ctrl: false,
      });
    // One that draws itself keeps its rows as they are.
    const self = row(skillReadRenderers(theirs(true)), { path: "notes.md" });
    expect(plain(self.render(60))).toEqual([
      "",
      "their call",
      "their result",
      "second",
    ]);
    click(self, 3);
    expect(clicks).toEqual([1]);
    // In our box its result is found where it was drawn.
    const boxed = row(skillReadRenderers(theirs(false)), { path: "notes.md" });
    const rows = plain(boxed.render(60)).map((line) => line.trimEnd());
    click(boxed, rows.indexOf(" second"));
    expect(clicks).toEqual([1, 1]);
  });

  it("draws any other read as the box Pi puts around its own renderers", () => {
    const states = (definition: unknown) =>
      ["notes.md", "src/a.ts", "AGENTS.md"].flatMap((file) =>
        [undefined, true, false].flatMap((partial) =>
          [false, true].flatMap((isError) =>
            [false, true].flatMap((expanded) => {
              const component = row(
                definition,
                { path: file },
                {
                  result: partial !== undefined,
                  partial: partial === true,
                  isError,
                  expanded,
                },
              );
              return [component.render(60), component.render(9)];
            }),
          ),
        ),
      );
    expect(states(read())).toEqual(states(createReadToolDefinition("/r")));
  });

  it("counts a file among its reply's reads, but no skill and no picture", () => {
    expect(readsFile("read", { path: "src/a.ts" })).toBe(true);
    expect(readsFile("read", {})).toBe(true);
    expect(readsFile("bash", { path: "src/a.ts" })).toBe(false);
    expect(readsFile("read", { path: ".claude/skills/x/SKILL.md" })).toBe(
      false,
    );
    // Pi may draw it under the row, which then has to name it.
    expect(readsFile("read", { path: "shot.PNG" })).toBe(false);
    // And is told of as no part of a reply, however often Pi asks for its row.
    const told: string[] = [];
    const renderers = skillReadRenderers(createReadToolDefinition("/r"), {
      of: () => undefined,
      drawn: (id) => told.push(id),
    });
    const context = { toolCallId: "p", isPartial: true, expanded: false };
    renderers.renderCall?.({ path: "shot.png" }, theme, context as never);
    renderers.renderCall?.({ path: "a.ts" }, theme, {
      ...context,
      toolCallId: "f",
    } as never);
    expect(told).toEqual(["f"]);
  });

  it("draws the files a reply read as one row, until one is opened", () => {
    const replies = new ReplyCalls();
    let running = true;
    const groups: CallGroups = {
      of: (id) => replies.of(id, running),
      drawn: (id, state) => {
        replies.expand(id, state.expanded);
        replies.call(id);
      },
    };
    const made = (id: string, args: object, isError = false) => {
      const component = new ToolExecutionComponent(
        "read",
        id,
        args,
        {},
        skillReadRenderers(createReadToolDefinition("/r"), groups) as never,
        { requestRender: () => {} } as never,
        "/r",
      );
      component.updateResult({
        content: [{ type: "text", text: "the body" }],
        isError,
      });
      if (isError) replies.fail(id);
      return component;
    };
    const drawn = (component: ToolExecutionComponent) =>
      plain(component.render(60)).map((line) => line.trimEnd());
    const a = made("a", { path: "src/a.ts", offset: 40 });
    expect(drawn(a)).toEqual(["", "  READ  src/a.ts:40"]);
    // A skill is none of them, and keeps its own line.
    const skill = made("s", { path: ".claude/skills/trk/SKILL.md" });
    const b = made("b", { path: "src/b.ts" }, true);
    const c = made("c", { path: "notes.md" });
    expect(drawn(a)).toEqual([]);
    expect(drawn(b)).toEqual([]);
    expect(drawn(skill)).toEqual(["", "  SKILL  trk"]);
    expect(drawn(c)).toEqual(["", "  READ  3 · notes.md"]);
    running = false;
    expect(drawn(c)).toEqual(["", "  READ  3 files read · 1 failed"]);
    for (const width of [1, 5, 12])
      for (const line of c.render(width))
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    // Opened, each is the box Pi draws for an opened read, whichever was clicked.
    c.setExpanded(true);
    const pis = (args: object) => {
      const component = new ToolExecutionComponent(
        "read",
        "x",
        args,
        {},
        createReadToolDefinition("/r") as never,
        { requestRender: () => {} } as never,
        "/r",
      );
      component.updateResult({
        content: [{ type: "text", text: "the body" }],
        isError: false,
      });
      component.setExpanded(true);
      return component.render(60);
    };
    expect(a.render(60)).toEqual(pis({ path: "src/a.ts", offset: 40 }));
    expect(c.render(60)).toEqual(pis({ path: "notes.md" }));
    // One that failed alone says so.
    replies.part();
    const d = made("d", { path: "gone.md" }, true);
    expect(drawn(d)).toEqual(["", "  READ  ✕ gone.md"]);
  });

  it("takes the place of pi's label on a /skill:name block, however often it loads", () => {
    const block = () =>
      new SkillInvocationMessageComponent({
        name: "trk",
        location: "/s/SKILL.md",
        content: "Body",
        userMessage: undefined,
      }).render(60);
    discover(repo, true, "tui");
    discover(repo, true, "tui");
    const rows = block();
    expect(plain(rows).join("\n")).toContain(" SKILL  trk");
    expect(plain(rows).join("\n")).not.toContain("[skill]");
    for (const row of rows) expect(visibleWidth(row)).toBe(60);
  });
});
