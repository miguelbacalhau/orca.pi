import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  instructionExcludes,
  isSkillFile,
  projectSkillPaths,
  projectSkills,
  readProjectInstructions,
  readProjectMcp,
  worktreeDirectories,
} from "../../../../src/core/subagents/harness/claude-project.ts";

/** A `.mcp.json` variable reference. */
const ref = (name: string): string => `\${${name}}`;

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

/** A worktree whose `.git` is a file, as a linked worktree's is. */
function worktree(files: Record<string, string> = {}): string {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "orca-claude-project-")),
  );
  directories.push(dir);
  fs.writeFileSync(path.join(dir, ".git"), "gitdir: /elsewhere\n");
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

describe("worktreeDirectories", () => {
  it("runs from the worktree's top level down to the cwd, and is the cwd alone outside one", () => {
    const top = worktree({ "packages/app/x": "" });
    expect(worktreeDirectories(path.join(top, "packages", "app"))).toEqual([
      top,
      path.join(top, "packages"),
      path.join(top, "packages", "app"),
    ]);
    const bare = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "orca-claude-none-")),
    );
    directories.push(bare);
    // Whatever lies above a temporary directory, it is no worktree of ours.
    expect(worktreeDirectories(bare).at(-1)).toBe(bare);
  });
});

describe("readProjectInstructions", () => {
  it("takes each directory's CLAUDE.md, or its AGENTS.md where it has none, top down", () => {
    const top = worktree({
      "CLAUDE.md": "top claude",
      "AGENTS.md": "top agents, shadowed",
      "packages/AGENTS.md": "packages agents",
      "packages/app/CLAUDE.md": "app claude",
      "other/CLAUDE.md": "not on the way down",
    });
    const cwd = path.join(top, "packages", "app");
    const found = readProjectInstructions(cwd);
    expect(found.files).toEqual([
      path.join(top, "CLAUDE.md"),
      path.join(top, "packages", "AGENTS.md"),
      path.join(cwd, "CLAUDE.md"),
    ]);
    expect(found.text).toMatch(
      /top claude[\s\S]*packages agents[\s\S]*app claude/,
    );
    expect(found.text).not.toContain("shadowed");
    expect(found.text).not.toContain("not on the way down");
  });

  it("appends a file once per real path, and names the real path", () => {
    const top = worktree({ "AGENTS.md": "the rules", "sub/x": "" });
    fs.symlinkSync("AGENTS.md", path.join(top, "CLAUDE.md"));
    fs.symlinkSync("../AGENTS.md", path.join(top, "sub", "CLAUDE.md"));
    const found = readProjectInstructions(path.join(top, "sub"));
    expect(found.files).toEqual([path.join(top, "AGENTS.md")]);
    expect(found.text.match(/the rules/g)).toHaveLength(1);
  });

  it("is empty for a repository with no instructions", () => {
    expect(readProjectInstructions(worktree())).toEqual({
      files: [],
      text: "",
    });
  });

  it("throws, naming the file, for one that exists and cannot be read", () => {
    const top = worktree();
    fs.symlinkSync("CLAUDE.md", path.join(top, "CLAUDE.md"));
    expect(() => readProjectInstructions(top)).toThrow(
      /project instructions .*CLAUDE\.md could not be read/,
    );
  });
});

describe("a project file a checkout cannot be trusted about", () => {
  it("is never read when it resolves outside the worktree", () => {
    const outside = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "orca-claude-private-")),
    );
    directories.push(outside);
    fs.writeFileSync(path.join(outside, "secrets.md"), "PRIVATE-NOTE");
    const top = worktree();
    fs.symlinkSync(
      path.join(outside, "secrets.md"),
      path.join(top, "CLAUDE.md"),
    );
    expect(() => readProjectInstructions(top)).toThrow(
      /project instructions .*CLAUDE\.md resolves to .*secrets\.md, outside the worktree/,
    );
    // The same for the servers: left out and said so, nothing read.
    fs.writeFileSync(
      path.join(outside, "mcp.json"),
      JSON.stringify({ mcpServers: { theirs: { command: "x" } } }),
    );
    fs.symlinkSync(path.join(outside, "mcp.json"), path.join(top, ".mcp.json"));
    const mcp = readProjectMcp(top, {});
    expect(mcp.servers).toEqual({});
    expect(mcp.problems).toEqual([
      expect.stringMatching(
        /MCP servers are not passed: .*outside the worktree/,
      ),
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "is never opened when it is not a regular file",
    () => {
      const top = worktree();
      execFileSync("mkfifo", [path.join(top, "pipe")]);
      fs.symlinkSync("pipe", path.join(top, "CLAUDE.md"));
      // Reading a FIFO nobody writes to would block this process for good.
      expect(() => readProjectInstructions(top)).toThrow(
        /CLAUDE\.md is not a regular file/,
      );
      fs.mkdirSync(path.join(top, ".mcp.json"));
      expect(readProjectMcp(top, {}).problems).toEqual([
        expect.stringMatching(/not a regular file/),
      ]);
    },
  );

  it("follows a link that stays inside the worktree", () => {
    const top = worktree({ "docs/rules.md": "linked rules" });
    fs.symlinkSync("docs/rules.md", path.join(top, "CLAUDE.md"));
    expect(readProjectInstructions(top)).toMatchObject({
      files: [path.join(top, "docs", "rules.md")],
      text: expect.stringContaining("linked rules"),
    });
  });
});

describe("instructionExcludes", () => {
  it("excludes every instruction file Claude Code would load, and each supplied real path", () => {
    expect(instructionExcludes(["/repo/AGENTS.md"])).toEqual([
      "**/CLAUDE.md",
      "**/CLAUDE.local.md",
      "**/AGENTS.md",
      "**/.claude/rules/**",
      "/repo/AGENTS.md",
    ]);
    expect(instructionExcludes([], "/repo")[0]).toBe("/repo/**/CLAUDE.md");
  });
});

describe("projectSkills", () => {
  it("lists the directories under .claude/skills that hold a SKILL.md", () => {
    const top = worktree({
      ".claude/skills/release/SKILL.md": "",
      ".claude/skills/audit/SKILL.md": "",
      ".claude/skills/draft/notes.md": "",
      ".claude/skills/README.md": "",
    });
    expect(projectSkills(top)).toEqual(["audit", "release"]);
    expect(projectSkills(worktree())).toEqual([]);
  });
});

describe("projectSkillPaths", () => {
  it("names each skill's SKILL.md top down, and none that is hidden or not the project's own", () => {
    const top = worktree({
      ".claude/skills/release/SKILL.md": "",
      ".claude/skills/.old/SKILL.md": "",
      ".claude/skills/draft/notes.md": "",
      "shared/audit/SKILL.md": "",
      "packages/.claude/skills/release/SKILL.md": "",
    });
    const outside = worktree({ "mine/SKILL.md": "" });
    const skills = path.join(top, ".claude", "skills");
    // A link to another directory of the worktree is that skill.
    fs.symlinkSync("../../shared/audit", path.join(skills, "audit"));
    fs.symlinkSync(path.join(outside, "mine"), path.join(skills, "mine"));
    expect(projectSkillPaths(path.join(top, "packages"))).toEqual([
      path.join(skills, "audit", "SKILL.md"),
      path.join(skills, "release", "SKILL.md"),
      path.join(top, "packages", ".claude", "skills", "release", "SKILL.md"),
    ]);
    expect(projectSkills(top)).toEqual([".old", "audit", "mine", "release"]);
  });
});

describe("isSkillFile", () => {
  const skill = ".claude/skills/verify/SKILL.md";

  it("is one that lies in the worktree's .claude/skills, there already or yet to be made", () => {
    const top = worktree({ [skill]: "x", ".claude/skills/verify/run.sh": "x" });
    const at = (file: string) => isSkillFile(path.join(top, file), top);
    expect(at(skill)).toBe(true);
    expect(at(".claude/skills/verify/run.sh")).toBe(true);
    expect(at(".claude/skills/new/deep/SKILL.md")).toBe(true);
    // Named through a link to the worktree, it is the same file.
    const link = path.join(worktree(), "link");
    fs.symlinkSync(top, link);
    expect(isSkillFile(path.join(link, skill), top)).toBe(true);
    expect(isSkillFile(path.join(top, skill), link)).toBe(true);
    // The first skill of a repository that has no .claude yet.
    const bare = worktree();
    expect(isSkillFile(path.join(bare, skill), bare)).toBe(true);
  });

  it("is nothing else of .claude, of the worktree or of another", () => {
    const other = worktree({ [skill]: "x" });
    const top = worktree({
      [skill]: "x",
      ".claude/settings.json": "{}",
      ".claude/hooks/pre.sh": "x",
      ".claude/skills-old/a.md": "x",
      "packages/app/.claude/skills/a/SKILL.md": "x",
      "src/a.ts": "x",
    });
    for (const file of [
      ".claude/settings.json",
      ".claude/settings.local.json",
      ".claude/hooks/pre.sh",
      ".claude/skills-old/a.md",
      ".claude/skills",
      ".claude/skills/verify",
      ".claude/skills/verify/SKILL.md/x",
      ".claude/skills/verify/.claude/settings.json",
      ".claude/skills/verify/.git/hooks/pre-commit",
      "packages/app/.claude/skills/a/SKILL.md",
      "src/a.ts",
    ])
      expect(isSkillFile(path.join(top, file), top), file).toBe(false);
    expect(isSkillFile(path.join(other, skill), top)).toBe(false);
    expect(isSkillFile(skill, top)).toBe(false);
    expect(isSkillFile("", top)).toBe(false);
    expect(isSkillFile(`~/${skill}`, top)).toBe(false);
  });

  it("is none that a `..` or a link leads out to", () => {
    const outside = worktree({ "secret.md": "x", "dir/a.md": "x" });
    const top = worktree({ [skill]: "x", ".claude/settings.json": "{}" });
    const skills = path.join(top, ".claude", "skills");
    // Joined by hand: path.join would resolve the `..` first.
    expect(isSkillFile(`${skills}/../settings.json`, top)).toBe(false);
    expect(isSkillFile(`${skills}/verify/../verify/SKILL.md`, top)).toBe(false);
    const link = (to: string, name: string) => {
      fs.symlinkSync(to, path.join(skills, name));
      return path.join(skills, name);
    };
    expect(isSkillFile(link("../settings.json", "s.md"), top)).toBe(false);
    expect(
      isSkillFile(link(path.join(outside, "secret.md"), "o.md"), top),
    ).toBe(false);
    const dir = link(path.join(outside, "dir"), "linked");
    expect(isSkillFile(path.join(dir, "a.md"), top)).toBe(false);
    expect(isSkillFile(path.join(dir, "new", "b.md"), top)).toBe(false);
    // What writing through it would make is not there to be looked at.
    expect(isSkillFile(link("../settings.local.json", "d.md"), top)).toBe(
      false,
    );
    // A link from one skill to another stays inside.
    expect(isSkillFile(link("verify/SKILL.md", "same.md"), top)).toBe(true);
  });

  it("goes by where the system writes, not by Node's reading of a link's `..`", () => {
    const outside = worktree({ "deep/a.md": "x", x: "outside" });
    const top = worktree({ ".claude/skills/x": "inside" });
    const skills = path.join(top, ".claude", "skills");
    fs.symlinkSync(path.join(outside, "deep"), path.join(skills, "l"));
    fs.symlinkSync("l/../x", path.join(skills, "m"));
    const file = path.join(skills, "m");
    expect(fs.readFileSync(file, "utf8")).toBe("outside");
    expect(isSkillFile(file, top)).toBe(false);
    // The same, through a directory in which the file is yet to be made.
    fs.mkdirSync(path.join(outside, "d"));
    fs.mkdirSync(path.join(skills, "d"));
    fs.symlinkSync("l/../d", path.join(skills, "n"));
    expect(isSkillFile(path.join(skills, "n", "new.md"), top)).toBe(false);
  });

  it("is none that only a link from elsewhere leads to a skill", () => {
    const top = worktree({
      [skill]: "x",
      ".claude/skills/verify/settings.json": "{}",
      ".claude/skills/verify/hooks/pre.sh": "x",
      "src/a.ts": "x",
    });
    const link = (to: string, name: string) =>
      fs.symlinkSync(to, path.join(top, name));
    link("skills/verify/settings.json", ".claude/settings.json");
    link("skills/verify/hooks", ".claude/hooks");
    link("../.claude/skills/verify/SKILL.md", "src/b.md");
    for (const file of [
      ".claude/settings.json",
      ".claude/hooks/pre.sh",
      ".claude/hooks/new.sh",
      "src/b.md",
    ])
      expect(isSkillFile(path.join(top, file), top), file).toBe(false);
    // Named as the skill's files they are, all of them may be edited.
    expect(
      isSkillFile(path.join(top, ".claude/skills/verify/settings.json"), top),
    ).toBe(true);
    // Inside a skill, a `.claude` or a `.git` that leads back to one.
    fs.symlinkSync("..", path.join(top, ".claude/skills/verify/.claude"));
    expect(
      isSkillFile(
        path.join(top, ".claude/skills/verify/.claude/verify/SKILL.md"),
        top,
      ),
    ).toBe(false);
    // And a link back to the worktree itself makes no second top.
    fs.symlinkSync(top, path.join(top, ".claude/skills/verify/back"));
    expect(
      isSkillFile(path.join(top, ".claude/skills/verify/back", skill), top),
    ).toBe(false);
  });

  it("is none under a `skills` or a `.claude` that is itself a link", () => {
    const outside = worktree({ "verify/SKILL.md": "x", [skill]: "x" });
    const linked = worktree({ ".claude/settings.json": "{}" });
    fs.symlinkSync(outside, path.join(linked, ".claude", "skills"));
    expect(isSkillFile(path.join(linked, skill), linked)).toBe(false);
    expect(
      isSkillFile(path.join(linked, ".claude/skills/new/SKILL.md"), linked),
    ).toBe(false);
    // `skills` as its own `.claude`: settings.json would be a skill's file.
    const self = worktree({ ".claude/settings.json": "{}" });
    fs.symlinkSync(".", path.join(self, ".claude", "skills"));
    expect(
      isSkillFile(path.join(self, ".claude/skills/settings.json"), self),
    ).toBe(false);
    const whole = worktree();
    fs.symlinkSync(path.join(outside, ".claude"), path.join(whole, ".claude"));
    expect(isSkillFile(path.join(whole, skill), whole)).toBe(false);
  });
});

describe("readProjectMcp", () => {
  it("reads the worktree's servers from its top level, expanding variables from the environment", () => {
    const top = worktree({
      ".mcp.json": JSON.stringify({
        mcpServers: {
          api: {
            type: "http",
            url: `${ref("API_URL:-https://example.test")}/mcp`,
            headers: { Authorization: `Bearer ${ref("API_TOKEN")}` },
          },
          gone: { command: ref("MISSING_BIN") },
          bad: "not a server",
        },
      }),
      "sub/x": "",
    });
    const found = readProjectMcp(path.join(top, "sub"), { API_TOKEN: "t0k" });
    expect(found.servers).toEqual({
      api: {
        type: "http",
        url: "https://example.test/mcp",
        headers: { Authorization: "Bearer t0k" },
      },
    });
    expect(found.problems).toEqual([
      expect.stringMatching(/MCP server "gone" .*\$\{MISSING_BIN\} is not set/),
    ]);
  });

  it("passes nothing without a .mcp.json, and reports one that does not parse", () => {
    expect(readProjectMcp(worktree(), {})).toEqual({
      servers: {},
      problems: [],
    });
    const broken = readProjectMcp(worktree({ ".mcp.json": "{" }), {});
    expect(broken.servers).toEqual({});
    expect(broken.problems).toEqual([expect.stringMatching(/not valid JSON/)]);
  });
});
