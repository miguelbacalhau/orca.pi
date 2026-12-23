import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createReadToolDefinition,
  type ExtensionAPI,
  initTheme,
  SkillInvocationMessageComponent,
  type Theme,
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
import { skillReadRenderers } from "../../../src/core/skills/api.ts";
import skillsExtension from "../../../src/core/skills/index.ts";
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
  const draw = (args: { path: string }, expanded = false, isError = false) => {
    const read = skillReadRenderers(createReadToolDefinition("/r"));
    const context = {
      args,
      cwd: "/r",
      state: {},
      isError,
      expanded,
      showImages: false,
    } as never;
    return plain([
      ...(read.renderCall?.(args, theme, context).render(60) ?? []),
      ...(read
        .renderResult?.(
          { content: [{ type: "text", text: "the body" }], details: undefined },
          { expanded, isPartial: false },
          theme,
          context,
        )
        .render(60) ?? []),
    ])
      .join("\n")
      .replace(/ +$/gm, "");
  };

  it("leads a read that loads a skill, and no other", () => {
    const args = { path: ".claude/skills/trk/SKILL.md" };
    expect(draw(args)).toBe(" SKILL  trk\n\nLoaded");
    // Pi's own result starts with that empty row.
    expect(draw(args, true)).toBe(" SKILL  trk\n\nthe body");
    expect(draw(args, false, true)).toBe(" SKILL  trk\n\nthe body");
    expect(draw({ path: "notes.md" })).toContain("read notes.md");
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
