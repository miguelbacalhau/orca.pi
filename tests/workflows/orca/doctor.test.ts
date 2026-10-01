import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseHeader,
  setupFile,
  setupStatus,
} from "../../../src/core/provision/api.ts";
import {
  type DoctorAnswer,
  lineDiff,
  provisioningLine,
  REPAIR_ROUNDS,
  runDoctor,
} from "../../../src/workflows/orca/doctor.ts";
import type {
  AgentRequest,
  StageRunner,
} from "../../../src/workflows/orca/stage-runner.ts";
import { commitFile } from "../../core/worktree/fixture.ts";
import { decline, fixture } from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function answer(overrides: Partial<DoctorAnswer> = {}): DoctorAnswer {
  return {
    outcome: "derived",
    candidate: "echo installing\n",
    check: "test -f README.md",
    sources: ["package.json"],
    report: {
      whatItDoes: "Installs dependencies.",
      excluded: "`scripts/dev.sh`: starts a server.",
      warmCost: "A second run is a no-op.",
      concurrency: "Only the package manager's own cache.",
      secretsExpected: ".npmrc",
      openQuestions: "",
    },
    ...overrides,
  };
}

/** A doctor agent answering from `answers` in turn, recording every request. */
function doctorAgent(...answers: DoctorAnswer[]) {
  const requests: AgentRequest[] = [];
  const agent: StageRunner = async <T extends TSchema>(
    request: AgentRequest<T>,
  ): Promise<Static<T>> => {
    requests.push(request);
    if (request.stage !== "doctor")
      throw new Error(`Unexpected stage ${request.stage}`);
    const next = answers[Math.min(requests.length, answers.length) - 1];
    return structuredClone(next) as Static<T>;
  };
  return { agent, requests };
}

async function setup(ui: Partial<ExtensionContext["ui"]> = {}) {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  commitFile(f.bare.main, "package.json", "{}\n");
  const notify = vi.fn();
  const input = vi.fn(async () => "");
  const confirm = vi.fn(async () => true);
  const ctx = {
    ...f.ctx,
    ui: { ...f.ctx.ui, notify, input, confirm, ...ui },
  } as unknown as ExtensionContext;
  return { ...f, ctx, notify, input, confirm };
}

// Each case runs real git and a provisioning script; the 5s default is too tight under load.
describe("/orca doctor", { timeout: 20000 }, () => {
  it("derives, verifies, and installs behind a header only after approval", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(answer());

    await runDoctor(f.ctx, { pi: f.pi, agent }, "doctor");

    expect(requests).toHaveLength(1);
    expect(requests[0].options).toMatchObject({
      cwd: f.bare.main,
      tools: ["read", "grep", "find", "ls"],
      noExtensions: true,
      storageRoot: path.join(f.repo.storage, "doctor", "agents"),
      model: "fake/model",
    });
    const task = JSON.parse(requests[0].prompt);
    expect(task).toMatchObject({
      repositoryRoot: f.bare.root,
      trunk: "main",
      currentSetup: null,
      status: { state: "absent" },
      secrets: "absent",
    });
    const text = fs.readFileSync(setupFile(f.bare.root), "utf8");
    const header = parseHeader(text);
    expect(header.derivedFrom).toBe("package.json");
    expect(header.verified).toMatch(
      /^\d{4}-\d{2}-\d{2} rc=0 check_rc=0 seconds=\d+ check="test -f README\.md"$/,
    );
    expect(text.endsWith("\necho installing\n")).toBe(true);
    expect(await setupStatus(f.pi, f.bare.root)).toMatchObject({
      state: "current",
    });
    expect(f.pi.appendEntry).toHaveBeenLastCalledWith("orca:notice", {
      level: "success",
      text: expect.stringMatching(/^Installed .*\.orca\/setup[\s\S]*\.npmrc/),
    });
    // The throwaway worktree is gone and ownership released.
    expect(
      fs.readdirSync(f.bare.root).filter((n) => n.startsWith("orca-doctor-")),
    ).toEqual([]);
    expect(fs.existsSync(path.join(f.repo.storage, "doctor", "owner"))).toBe(
      false,
    );
  });

  it("sends a failing verification back twice, then stops without installing", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(
      answer({ candidate: "echo 'no lockfile' >&2; exit 1\n" }),
    );

    await runDoctor(f.ctx, { pi: f.pi, agent }, "doctor");

    expect(requests).toHaveLength(REPAIR_ROUNDS + 1);
    const revision = JSON.parse(requests[1].prompt).revision;
    expect(revision.verification).toMatchObject({ rc: 1, clean: true });
    expect(revision.verification.tail).toContain("no lockfile");
    expect(JSON.parse(requests[2].prompt).revision.repairRoundsLeft).toBe(0);
    expect(fs.existsSync(setupFile(f.bare.root))).toBe(false);
    expect(f.pi.appendEntry).toHaveBeenLastCalledWith("orca:notice", {
      level: "warning",
      text: expect.stringMatching(
        /still fails verification.*nothing installed/,
      ),
    });
  });

  it("fails a candidate that dirties the tree and asks for a revision", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(
      answer({ candidate: "echo '{\"x\":1}' > package.json\n" }),
      answer(),
    );

    await runDoctor(f.ctx, { pi: f.pi, agent }, "doctor");

    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[1].prompt).revision.verification).toMatchObject({
      rc: 0,
      clean: false,
    });
    expect(fs.existsSync(setupFile(f.bare.root))).toBe(true);
  });

  it("installs nothing when the doctor is undetermined, and reruns with the user's answer", async () => {
    const input = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce("we run make deps")
      .mockResolvedValue("");
    const f = await setup({ input });
    const undetermined = answer({
      outcome: "undetermined",
      candidate: "",
      report: { ...answer().report, openQuestions: "How are deps installed?" },
    });
    const { agent, requests } = doctorAgent(undetermined, undetermined);

    await runDoctor(f.ctx, { pi: f.pi, agent }, "init");

    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[1].prompt).userAnswer).toBe("we run make deps");
    expect(f.pi.appendEntry).toHaveBeenCalledWith("orca:notice", {
      level: "warning",
      text: expect.stringContaining("How are deps installed?"),
    });
    expect(fs.existsSync(setupFile(f.bare.root))).toBe(false);
    expect(f.pi.appendEntry).toHaveBeenLastCalledWith("orca:notice", {
      level: "info",
      text: expect.stringMatching(/^Nothing installed\. Report: /),
    });
  });

  it("installs nothing when the user declines, whatever the agent wrote", async () => {
    const f = await setup({ select: decline });
    const { agent } = doctorAgent(answer());

    await runDoctor(f.ctx, { pi: f.pi, agent }, "doctor");

    expect(fs.existsSync(setupFile(f.bare.root))).toBe(false);
    // The report sits in the chat, and so does what became of it.
    expect(f.pi.appendEntry).toHaveBeenCalledWith(
      "orca:document",
      expect.objectContaining({
        title: "Install worktree provisioning",
        summary: expect.stringContaining("## Provisioning: derived"),
        details: expect.stringContaining("### Verification output"),
      }),
    );
    expect(f.pi.appendEntry).toHaveBeenCalledWith("orca:notice", {
      level: "info",
      text: "Declined: Install worktree provisioning",
    });
    expect(f.pi.appendEntry).toHaveBeenLastCalledWith("orca:notice", {
      level: "info",
      text: expect.stringMatching(/^Nothing installed\. Report: /),
    });
  });

  it("shows the state first and runs nothing when the deep pass is declined", async () => {
    const f = await setup({ confirm: vi.fn(async () => false) });
    const { agent, requests } = doctorAgent(answer());

    await runDoctor(f.ctx, { pi: f.pi, agent }, "doctor");

    expect(requests).toEqual([]);
    expect(f.pi.appendEntry).toHaveBeenCalledWith("orca:notice", {
      level: "warning",
      text: ".orca/setup: absent — worktrees get tracked files only\n.orca/secrets: absent",
    });
  });

  it("points outside a bare layout at /worktree init", async () => {
    const f = await setup();
    const plain = fs.mkdtempSync(path.join(f.bare.root, "..", "orca-plain-"));
    cleanups.push(() => fs.rmSync(plain, { recursive: true, force: true }));
    const { agent, requests } = doctorAgent(answer());

    await runDoctor({ ...f.ctx, cwd: plain }, { pi: f.pi, agent }, "init");

    expect(requests).toEqual([]);
    expect(f.notify).toHaveBeenCalledWith(
      expect.stringMatching(/^\/orca init: .*\/worktree init/),
      "warning",
    );
  });
});

describe("lineDiff", () => {
  it("keeps every line and marks the edits", () => {
    expect(lineDiff("a\nb\nc\n", "a\nc\nd\n")).toBe("  a\n- b\n  c\n+ d");
  });
});

describe("provisioningLine", () => {
  it("reports current quietly and warns on every other state", () => {
    expect(
      provisioningLine({
        state: "current",
        fingerprint: "abc1234",
        header: { verified: "2026-09-24 rc=0" },
        lines: 1,
      }),
    ).toBe("Provisioning: current (verified 2026-09-24)");
    expect(provisioningLine({ state: "absent" })).toMatch(
      /^⚠ Provisioning: absent — worktrees get tracked files only\. Run \/orca doctor\.$/,
    );
    expect(provisioningLine({ state: "unstamped", lines: 2 })).toMatch(
      /^⚠ Provisioning: unstamped/,
    );
    expect(
      provisioningLine({
        state: "drifted",
        fingerprint: "abc1234",
        current: "def5678",
        changed: ["bun.lock", "package.json"],
        header: {},
        lines: 1,
      }),
    ).toContain(
      "drifted — changed since .orca/setup was derived: bun.lock, package.json",
    );
  });
});
