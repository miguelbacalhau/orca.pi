import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it } from "vitest";
import spawnedChild from "../../../src/session/spawn/child.ts";

let cwd: string;
beforeEach(() => {
  cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "child-")));
  fs.mkdirSync(path.join(cwd, ".git"));
  fs.mkdirSync(path.join(cwd, ".claude/skills/audit"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".claude/skills/audit/SKILL.md"), "x");
});
afterEach(() => {
  fs.rmSync(cwd, { recursive: true, force: true });
});

function loaded(active: string[] = []) {
  const tools: string[] = [];
  const handlers = new Map<string, (event: object, ctx: object) => unknown>();
  spawnedChild({
    registerTool: ({ name }: { name: string }) => tools.push(name),
    on: (name: string, handler: never) => handlers.set(name, handler),
    getActiveTools: () => active,
  } as unknown as ExtensionAPI);
  return { tools, handlers };
}

it("gives a spawned agent on pi the web, and no other tool of Orca's", () => {
  expect(loaded().tools).toEqual(["web_research"]);
});

it("shows it the project's skills only where the user trusts the project, and it may do more than read", () => {
  const skills = (trusted: boolean, ...tools: string[]) =>
    loaded(["read", ...tools]).handlers.get("resources_discover")?.(
      { cwd },
      { isProjectTrusted: () => trusted },
    );
  for (const tool of ["bash", "edit", "write"])
    expect(skills(true, tool)).toEqual({
      skillPaths: [path.join(cwd, ".claude/skills/audit/SKILL.md")],
    });
  expect(skills(true, "web_research")).toEqual({ skillPaths: [] });
  expect(skills(false, "bash")).toEqual({ skillPaths: [] });
});
