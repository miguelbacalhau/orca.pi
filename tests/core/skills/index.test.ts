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
import { drawnCall } from "../shell/drawn.ts";

/** The fixture's, with what a hue of our own draws through. */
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

describe("the rows of a read", () => {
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

  it("say of one that loads a skill which, on one line", () => {
    const args = { path: ".claude/skills/trk/SKILL.md" };
    expect(draw(args)).toEqual(["", " Skill    Loaded trk"]);
    // It loaded only once it did.
    const loading = ["", " Skill  … Loading trk"];
    expect(draw(args, { result: false })).toEqual(loading);
    expect(draw(args, { partial: true })).toEqual(loading);
    expect(draw(args, { isError: true })).toEqual([
      "",
      " Skill  ✕ trk could not be read · the body",
    ]);
    const refused = row(read(), args, { isError: true, expanded: true });
    refused.updateResult({
      content: [
        {
          type: "text",
          text: 'Validation failed for tool "read":\n  - path: missing\n\nReceived arguments:\n{\n  "limit": 1\n}',
        },
      ],
      isError: true,
    });
    const said = plain(refused.render(60)).join("\n");
    expect(said).toContain("- path: missing");
    expect(said).not.toContain("Received");
    // Opened, what it says is under it.
    expect(draw(args, { expanded: true })).toEqual([
      "",
      " Skill    Loaded trk",
      "          the body",
    ]);
    expect(draw(args, { expanded: true, isError: true })).toEqual([
      "",
      " Skill  ✕ trk could not be read",
      "          the body",
    ]);
    for (const width of [1, 2, 5, 9, 24])
      for (const drawn of row(read(), args).render(width))
        expect(visibleWidth(drawn)).toBeLessThanOrEqual(width);
  });

  it("keeps a skill's name on one row whatever its directory is called", () => {
    const rows = row(read(), { path: "a/foo\nbar/SKILL.md" }).render(60);
    expect(plain(rows).map((line) => line.trimEnd())).toEqual([
      "",
      " Skill    Loaded foo bar",
    ]);
  });

  it("leave to another extension what draws its rows itself", () => {
    const theirs = {
      ...createReadToolDefinition("/r"),
      renderShell: "self" as const,
    };
    expect(skillReadRenderers(theirs)).toBe(theirs);
  });

  it("name the file from where the session works, and why it was not read", () => {
    expect(draw({ path: "/r/src/a.ts" })).toEqual(["", " Read     src/a.ts"]);
    expect(draw({ path: path.join(dir, "home", "b.md") })).toEqual([
      "",
      " Read     ~/b.md",
    ]);
    // Its end says which file it is, so that stays where it is narrow.
    const deep = row(read(), { path: "packages/core/src/shell/groups.ts" });
    expect(plain(deep.render(36))).toEqual([
      "",
      " Read     …/src/shell/groups.ts",
    ]);
    const gone = row(read(), { path: "gone.md" }, { result: false });
    gone.updateResult({
      content: [
        {
          type: "text",
          text: "ENOENT: no such file or directory, access '/r/gone.md'",
        },
      ],
      isError: true,
    });
    expect(plain(gone.render(60))).toEqual([
      "",
      " Read   ✕ gone.md · there is no such file",
    ]);
    // Opened, its own words are under it and not said twice.
    gone.setExpanded(true);
    expect(plain(gone.render(80)).map((line) => line.trimEnd())).toEqual([
      "",
      " Read   ✕ gone.md",
      "          ENOENT: no such file or directory, access '/r/gone.md'",
    ]);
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

  it("keeps the empty lines that a file begins with, once opened", () => {
    const read = skillReadRenderers(createReadToolDefinition("/r"));
    expect(
      drawnCall(
        read,
        { text: "\n#!/bin/sh\necho ok\n" },
        { args: { path: "s.sh" }, expanded: true },
      ),
    ).toEqual([
      "",
      " Read     s.sh",
      "",
      "          #!/bin/sh",
      "          echo ok",
    ]);
  });

  it("does not say of a skill that it loads, once nobody knows", () => {
    const read = skillReadRenderers(createReadToolDefinition("/r"));
    expect(
      drawnCall(read, "lost", { args: { path: "/r/trk/SKILL.md" } }),
    ).toEqual(["", " Skill  ! trk · without a result"]);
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
      else replies.came(id);
      return component;
    };
    const drawn = (component: ToolExecutionComponent) =>
      plain(component.render(60)).map((line) => line.trimEnd());
    const a = made("a", { path: "src/a.ts", offset: 40 });
    expect(drawn(a)).toEqual(["", " Read     src/a.ts:40"]);
    // A skill is none of them, and keeps its own line.
    const skill = made("s", { path: ".claude/skills/trk/SKILL.md" });
    const b = made("b", { path: "src/b.ts" }, true);
    const c = made("c", { path: "notes.md" });
    expect(drawn(a)).toEqual([]);
    expect(drawn(b)).toEqual([]);
    expect(drawn(skill)).toEqual(["", " Skill    Loaded trk"]);
    expect(drawn(c)).toEqual(["", " Read   … 3 reads so far · notes.md"]);
    running = false;
    expect(drawn(c)).toEqual(["", " Read     3 reads · 1 failed"]);
    for (const width of [1, 5, 12])
      for (const line of c.render(width))
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    // Opened, each is there with what it read, whichever was clicked.
    c.setExpanded(true);
    expect(drawn(a)).toEqual([
      "",
      " Read     src/a.ts:40",
      "          the body",
    ]);
    expect(drawn(b)[1]).toBe(" Read   ✕ src/b.ts");
    expect(drawn(c)).toEqual(["", " Read     notes.md", "          the body"]);
    // One that failed alone says so.
    replies.part();
    const d = made("d", { path: "gone.md" }, true);
    expect(drawn(d)).toEqual(["", " Read   ✕ gone.md · the body"]);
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
