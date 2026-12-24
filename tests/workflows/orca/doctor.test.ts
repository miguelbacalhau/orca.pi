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
  describeVersion,
  runningVersion,
} from "../../../src/session/version/api.ts";
import { takeCheckSlot } from "../../../src/workflows/orca/check-slot.ts";
import {
  checksFile,
  checksStatus,
  readChecks,
} from "../../../src/workflows/orca/checks.ts";
import {
  APPROVE,
  type DoctorAnswer,
  lineDiff,
  REPAIR_ROUNDS,
  readinessLine,
  runDoctor,
} from "../../../src/workflows/orca/doctor.ts";
import type {
  AgentRequest,
  StageRunner,
} from "../../../src/workflows/orca/stage-runner.ts";
import { commitFile } from "../../core/worktree/fixture.ts";
import { answer as choose, decline, fixture } from "./fixture.ts";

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
    checks: [],
    checkSources: [],
    report: {
      whatItDoes: "Installs dependencies.",
      excluded: "`scripts/dev.sh`: starts a server.",
      warmCost: "A second run is a no-op.",
      concurrency: "Only the package manager's own cache.",
      secretsExpected: ".npmrc",
      openQuestions: "",
      checks: "",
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
  it("installs beside a build's checks, and waits for them before it runs its own", async () => {
    const f = await setup();
    const installing = path.join(f.repo.root, "installing");
    const checking = path.join(f.repo.root, "checking");
    const { agent } = doctorAgent(
      answer({ candidate: `touch ${installing}`, check: `touch ${checking}` }),
    );
    const end = await takeCheckSlot(
      f.repo,
      "20261106-120000-other",
      new AbortController().signal,
    );
    const done = runDoctor(f.ctx, { pi: f.pi, agent }, "doctor");
    await vi.waitFor(
      () =>
        expect(f.notify).toHaveBeenCalledWith(
          "The doctor waits for the checks of 20261106-120000-other",
          "info",
        ),
      { timeout: 10_000 },
    );
    expect(fs.existsSync(installing)).toBe(true);
    expect(fs.existsSync(checking)).toBe(false);
    end();
    await done;
    expect(fs.existsSync(checking)).toBe(true);
    expect(fs.readdirSync(path.join(f.repo.storage, "checks"))).toEqual([]);
  });

  it("keeps its turn while what its check started cannot be ended", async () => {
    const f = await setup();
    const file = path.join(f.repo.root, "group");
    const { agent } = doctorAgent(answer({ check: `echo $PPID > ${file}` }));
    let stuck = true;
    const kill = process.kill.bind(process);
    const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      const mine =
        fs.existsSync(file) && pid === -Number(fs.readFileSync(file, "utf8"));
      if (!mine || !stuck) return kill(pid, signal);
      try {
        kill(pid, signal);
      } catch {
        // It is gone, and looks as if it were not.
      }
      return true;
    });
    cleanups.push(() => spy.mockRestore());
    const queue = path.join(f.repo.storage, "checks");
    await runDoctor(f.ctx, { pi: f.pi, agent }, "doctor").catch(() => {});
    expect(fs.readdirSync(queue)).toHaveLength(1);
    stuck = false;
    await vi.waitFor(() => expect(fs.readdirSync(queue)).toEqual([]), 5000);
  });

  it("derives, verifies, and installs behind a header only after approval", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(answer());

    await runDoctor(f.ctx, { pi: f.pi, agent }, "doctor");

    expect(requests).toHaveLength(1);
    expect(requests[0].options).toMatchObject({
      cwd: f.bare.main,
      tools: ["read", "grep", "find", "ls"],
      noExtensions: true,
      model: "fake/model",
    });
    // No directory of its own for the agent's transcript: it is recorded
    // in the session's log root like every other child.
    expect(requests[0].options).not.toHaveProperty("storageRoot");
    expect(fs.existsSync(path.join(f.repo.storage, "doctor", "agents"))).toBe(
      false,
    );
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
      fs.readdirSync(f.bare.root).filter((n) => n.startsWith("orca..doctor-")),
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
    // The repository's document: no source, so it wears the ORCA chip.
    const document = vi
      .mocked(f.pi.appendEntry)
      .mock.calls.find(([type]) => type === "orca:document")?.[1];
    expect(document).not.toHaveProperty("source");
    // One quiet line says what became of it, and nothing after it.
    expect(f.pi.appendEntry).toHaveBeenLastCalledWith("orca:notice", {
      level: "quiet",
      text: "Declined: Install worktree provisioning",
    });
    expect(
      vi
        .mocked(f.pi.appendEntry)
        .mock.calls.some(([type]) => type === "obj:notice"),
    ).toBe(false);
  });

  it("shows the state first and runs nothing when the deep pass is declined", async () => {
    const f = await setup({ confirm: vi.fn(async () => false) });
    const { agent, requests } = doctorAgent(answer());

    await runDoctor(f.ctx, { pi: f.pi, agent }, "doctor");

    expect(requests).toEqual([]);
    // Which Orca answers is the first line.
    const running = describeVersion(await runningVersion(f.pi));
    expect(running).toMatch(/^Orca: \S/);
    expect(f.pi.appendEntry).toHaveBeenCalledWith("orca:notice", {
      level: "warning",
      text: `${running}\n.orca/setup: absent — worktrees get tracked files only\n.orca/checks.json: absent — nothing to gate on\n.orca/secrets: absent`,
    });
  });

  const good = {
    id: "readme",
    run: "test -f README.md",
    timeout: 30,
    gate: "phase" as const,
  };
  const final = {
    id: "deps",
    run: "test -f package.json",
    timeout: 30,
    gate: "final" as const,
  };
  const red = {
    id: "red",
    run: "echo broken >&2; exit 3",
    timeout: 30,
    gate: "phase" as const,
  };

  it("derives and proves checks, sends a red one back, and installs both files on one approval", async () => {
    const select = vi.fn(choose());
    const f = await setup({ select });
    const { agent, requests } = doctorAgent(
      answer({ checks: [good, red, final], checkSources: ["package.json"] }),
      answer({ checks: [good, final], checkSources: ["package.json"] }),
    );

    await runDoctor(f.ctx, { pi: f.pi, agent }, "doctor");

    expect(requests).toHaveLength(2);
    const revision = JSON.parse(requests[1].prompt).revision;
    expect(revision.failingChecks).toEqual([
      expect.objectContaining({
        id: "red",
        why: "red on the trunk (rc 3)",
        rc: 3,
        tail: expect.stringContaining("broken"),
      }),
    ]);
    // One dialog, each file approvable on its own.
    expect(select.mock.calls[0][1]).toEqual([
      APPROVE.both,
      APPROVE.setup,
      APPROVE.checks,
      "Full report",
      "Decline",
    ]);
    expect(fs.existsSync(setupFile(f.bare.root))).toBe(true);
    const read = readChecks(f.bare.root);
    if (read.state !== "valid") throw new Error(read.state);
    expect(read.file.checks).toEqual([good, final]);
    expect(Object.keys(read.file.provenance.sources)).toEqual(["package.json"]);
    expect(await checksStatus(f.pi, f.bare.root)).toMatchObject({
      state: "current",
    });
    expect(f.pi.appendEntry).toHaveBeenLastCalledWith("orca:notice", {
      level: "success",
      text: expect.stringMatching(
        /Installed .*\.orca\/setup[\s\S]*Installed .*\.orca\/checks\.json \(2 checks \(1 final\)\)/,
      ),
    });

    // A change to a source drifts the checks, and the readiness line says so.
    commitFile(f.bare.main, "package.json", '{"scripts":{}}\n');
    expect(await checksStatus(f.pi, f.bare.root)).toMatchObject({
      state: "drifted",
      changed: ["package.json"],
    });
  });

  it("leaves out a check still red after the repair rounds and names it", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(
      answer({ checks: [good, red], checkSources: ["package.json"] }),
    );

    await runDoctor(f.ctx, { pi: f.pi, agent }, "doctor");

    expect(requests).toHaveLength(REPAIR_ROUNDS + 1);
    const read = readChecks(f.bare.root);
    if (read.state !== "valid") throw new Error(read.state);
    expect(read.file.checks).toEqual([good]);
    const report = fs.readFileSync(
      path.join(f.repo.storage, "doctor", "report.md"),
      "utf8",
    );
    expect(report).toContain("### Left out, and why");
    expect(report).toContain(
      "`red` (`echo broken >&2; exit 3`): red on the trunk (rc 3)",
    );
    expect(f.pi.appendEntry).toHaveBeenLastCalledWith("orca:notice", {
      level: "success",
      text: expect.stringContaining("left out: red"),
    });
  });

  it("installs only the file the user approves", async () => {
    for (const [choice, setupInstalled, checksInstalled] of [
      [APPROVE.setup, true, false],
      [APPROVE.checks, false, true],
    ] as const) {
      const f = await setup({ select: choose(() => choice) });
      const { agent } = doctorAgent(
        answer({ checks: [good], checkSources: ["package.json"] }),
      );

      await runDoctor(f.ctx, { pi: f.pi, agent }, "doctor");

      expect(fs.existsSync(setupFile(f.bare.root))).toBe(setupInstalled);
      expect(fs.existsSync(checksFile(f.bare.root))).toBe(checksInstalled);
    }
  });

  it("rejects a check that dirties the tree and shows the diff against the installed checks", async () => {
    const select = vi.fn(choose());
    const f = await setup({ select });
    fs.mkdirSync(path.dirname(checksFile(f.bare.root)), { recursive: true });
    fs.writeFileSync(
      checksFile(f.bare.root),
      `${JSON.stringify({ provenance: { derivedAt: "2026-01-01T00:00:00.000Z", sources: {} }, checks: [final] })}\n`,
    );
    const dirty = {
      id: "fmt",
      run: "echo x >> package.json",
      timeout: 30,
      gate: "phase" as const,
    };
    const { agent, requests } = doctorAgent(
      answer({ checks: [good, dirty], checkSources: ["package.json"] }),
      answer({ checks: [good], checkSources: ["package.json"] }),
    );

    await runDoctor(f.ctx, { pi: f.pi, agent }, "doctor");

    const task = JSON.parse(requests[0].prompt);
    expect(task.currentChecks).toEqual([final]);
    expect(JSON.parse(requests[1].prompt).revision.failingChecks).toEqual([
      expect.objectContaining({
        id: "fmt",
        why: expect.stringMatching(/^left the tree dirty: .*package\.json/),
      }),
    ]);
    expect(f.pi.appendEntry).toHaveBeenCalledWith(
      "orca:document",
      expect.objectContaining({
        title: "Install worktree provisioning and checks",
        summary: expect.stringContaining(
          "+ readme (phase, 30s): test -f README.md\n- deps (final, 30s): test -f package.json",
        ),
      }),
    );
  });

  it("points outside a bare layout at /worktree init", async () => {
    const f = await setup();
    const plain = fs.mkdtempSync(path.join(f.bare.root, "..", "orca-plain-"));
    cleanups.push(() => fs.rmSync(plain, { recursive: true, force: true }));
    const { agent, requests } = doctorAgent(answer());

    await runDoctor({ ...f.ctx, cwd: plain }, { pi: f.pi, agent }, "init");

    expect(requests).toEqual([]);
    expect(f.notify).toHaveBeenCalledWith(
      expect.stringMatching(/^\/orca init: .*\/worktree init.*\nOrca: /),
      "warning",
    );
  });
});

describe("lineDiff", () => {
  it("keeps every line and marks the edits", () => {
    expect(lineDiff("a\nb\nc\n", "a\nc\nd\n")).toBe("  a\n- b\n  c\n+ d");
  });
});

describe("readinessLine", () => {
  const current = {
    state: "current" as const,
    file: {
      provenance: { derivedAt: "2026-09-24T00:00:00.000Z", sources: {} },
      checks: [
        {
          id: "test",
          run: "bun run test",
          timeout: 600,
          gate: "phase" as const,
        },
        {
          id: "e2e",
          run: "bun run e2e",
          timeout: 1800,
          gate: "final" as const,
        },
      ],
    },
  };
  const setup = {
    state: "current" as const,
    fingerprint: "abc1234",
    header: { verified: "2026-09-24 rc=0" },
    lines: 1,
  };

  it("names both files, quietly when both are current", () => {
    expect(readinessLine(setup, current)).toBe(
      "Provisioning: current (verified 2026-09-24) · Checks: current (2 checks (1 final))",
    );
  });

  it("warns and points at /orca doctor when either one is not current", () => {
    expect(readinessLine({ state: "absent" }, current)).toMatch(
      /^! Provisioning: absent — worktrees get tracked files only · Checks: current .*\. Run \/orca doctor\.$/,
    );
    expect(readinessLine({ state: "unstamped", lines: 2 }, current)).toMatch(
      /^! Provisioning: unstamped/,
    );
    expect(
      readinessLine(
        {
          state: "drifted",
          fingerprint: "abc1234",
          current: "def5678",
          changed: ["bun.lock", "package.json"],
          header: {},
          lines: 1,
        },
        current,
      ),
    ).toContain(
      "drifted — changed since .orca/setup was derived: bun.lock, package.json",
    );
    expect(readinessLine(setup, { state: "absent" })).toBe(
      "! Provisioning: current (verified 2026-09-24) · Checks: absent — no .orca/checks.json to gate on. Run /orca doctor.",
    );
    expect(
      readinessLine(setup, {
        ...current,
        state: "drifted",
        changed: ["ci.yml"],
      }),
    ).toMatch(
      /Checks: drifted — changed since \.orca\/checks\.json was derived: ci\.yml\. Run \/orca doctor\.$/,
    );
    expect(
      readinessLine(setup, { state: "invalid", reason: "not JSON" }),
    ).toContain("Checks: invalid .orca/checks.json (not JSON)");
  });
});
