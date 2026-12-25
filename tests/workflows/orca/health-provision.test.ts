import * as fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  installSetup,
  type Provisioning,
  setupFile,
} from "../../../src/core/provision/api.ts";
import { noteSetupFailure } from "../../../src/workflows/orca/health-provision.ts";
import {
  healthDir,
  readSignals,
} from "../../../src/workflows/orca/health-store.ts";
import { commitFile } from "../../core/worktree/fixture.ts";
import { fixture } from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const run = (setup: Partial<Provisioning["setup"]> = {}): Provisioning => ({
  arrival: "created",
  secrets: undefined,
  error: undefined,
  setup: {
    outcome: "failed",
    stamped: true,
    rc: 3,
    seconds: 2,
    tail: "npm ERR! \x1b[31mnetwork request failed\x1b[0m",
    ...setup,
  },
});

async function setup() {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  commitFile(f.bare.main, "package.json", "{}\n");
  await installSetup(f.pi, f.repo.root, "exit 3\n", {
    sources: ["package.json"],
    verified: "-",
  });
  const dir = healthDir(f.repo.storage);
  const note = (result: Provisioning, objective?: string) =>
    noteSetupFailure(f.pi, f.repo, result, {
      cwd: f.bare.feature,
      ...(objective ? { objective } : {}),
    });
  return { ...f, dir, note };
}

describe("a setup that is current and fails", () => {
  it("is filed as Orca's own signal, with the end of its output, and counted when it repeats", async () => {
    const f = await setup();
    const failed = run();
    // The result goes on as it came.
    expect(await f.note(failed, "20261225-100000-fix")).toBe(failed);
    const [signal] = readSignals(f.dir);
    expect(signal).toMatchObject({
      from: { kind: "orca", stage: "provision" },
      objective: "20261225-100000-fix",
      count: 1,
      where: `bash .orca/setup in ${f.bare.feature}`,
    });
    expect(signal.key).toMatch(/^setup-failed:[0-9a-f]{16}$/);
    expect(signal.what).toContain("failed with rc 3");
    // The script's output, without what a terminal would obey.
    expect(signal.what).toContain("npm ERR! network request failed");
    expect(signal.what).not.toContain("\x1b");
    await f.note(run({ outcome: "timeout", rc: 124, seconds: 900 }));
    expect(readSignals(f.dir)).toMatchObject([{ count: 2 }]);
    // Another script is another signal.
    await installSetup(f.pi, f.repo.root, "exit 4\n", {
      sources: ["package.json"],
      verified: "-",
    });
    await f.note(run({ outcome: "timeout", rc: 124, seconds: 900 }));
    expect(readSignals(f.dir)).toHaveLength(2);
    expect(readSignals(f.dir)[1].what).toContain("ran out of time after 900 s");
  });

  it("files nothing for a run that went well, nor for a script that is a live issue already", async () => {
    const f = await setup();
    await f.note(run({ outcome: "ok", rc: 0, tail: "" }));
    await f.note(run({ outcome: "absent", stamped: undefined }));
    // Hand-written: its drift check cannot work, which the list says.
    await f.note(run({ stamped: false }));
    // Drifted: what it was derived from moved.
    commitFile(f.bare.main, "package.json", '{"name":"x"}\n');
    await f.note(run());
    expect(readSignals(f.dir)).toEqual([]);
  });

  it("never fails whoever provisions", async () => {
    const f = await setup();
    fs.rmSync(setupFile(f.repo.root));
    const failed = run();
    expect(await f.note(failed)).toBe(failed);
    const broken = {
      exec: async () => {
        throw new Error("git is gone");
      },
    };
    await installSetup(f.pi, f.repo.root, "exit 3\n", {
      sources: ["package.json"],
      verified: "-",
    });
    expect(
      await noteSetupFailure(broken as never, f.repo, failed, { cwd: "/x" }),
    ).toBe(failed);
    expect(readSignals(f.dir)).toEqual([]);
  });
});
