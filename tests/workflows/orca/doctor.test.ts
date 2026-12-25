import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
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
  checkLine,
  checksFile,
  checksStatus,
  installChecks,
  type RepoCheck,
  readChecks,
} from "../../../src/workflows/orca/checks.ts";
import { createOrcaCommand } from "../../../src/workflows/orca/commands.ts";
import {
  APPROVE,
  type DoctorAnswer,
  type DoctorRequest,
  lineDiff,
  REPAIR_ROUNDS,
  readinessLine,
  refusedPaths,
  runDoctor,
  sortChecks,
} from "../../../src/workflows/orca/doctor.ts";
import {
  describeFix,
  doctorList,
  fixOf,
  objectiveOf,
} from "../../../src/workflows/orca/doctor-fix.ts";
import {
  decide,
  fileSignal,
  healthDir,
  improvementsDir,
  readMarks,
  writeEntry,
} from "../../../src/workflows/orca/health-store.ts";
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

const problem = {
  about: "project" as const,
  cause: "The lint check reads a stale cache",
  improvement: "Clear it first",
  evidence: ["checks.json: lint"],
  orca: "0.1.1 abc1234",
  repository: "/repo",
};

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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "orca-doctor-home-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  const notify = vi.fn();
  const input = vi.fn(async () => "");
  const confirm = vi.fn(async () => true);
  const ctx = {
    ...f.ctx,
    ui: { ...f.ctx.ui, notify, input, confirm, ...ui },
  } as unknown as ExtensionContext;
  /** What Orca said in the chat, as lasting notices. */
  const notices = () =>
    vi
      .mocked(f.pi.appendEntry)
      .mock.calls.filter(([type]) => type === "orca:notice")
      .map(([, data]) => (data as { text: string }).text);
  return {
    ...f,
    ctx,
    home,
    dir: healthDir(f.repo.storage),
    notify,
    input,
    confirm,
    notices,
  };
}

// Each case runs real git and a provisioning script; the 5s default is too tight under load.
describe("/orca doctor", () => {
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
    const done = runDoctor(
      f.ctx,
      { pi: f.pi, agent, home: f.home },
      { verb: "fix", id: "setup" },
    );
    await vi.waitFor(() =>
      expect(f.notify).toHaveBeenCalledWith(
        "The doctor waits for the checks of 20261106-120000-other",
        "info",
      ),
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
    await runDoctor(
      f.ctx,
      { pi: f.pi, agent, home: f.home },
      { verb: "fix", id: "setup" },
    ).catch(() => {});
    expect(fs.readdirSync(queue)).toHaveLength(1);
    stuck = false;
    await vi.waitFor(() => expect(fs.readdirSync(queue)).toEqual([]));
  });

  it("derives, verifies, and installs behind a header only after approval", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(answer());

    await runDoctor(
      f.ctx,
      { pi: f.pi, agent, home: f.home },
      { verb: "fix", id: "setup" },
    );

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

    await runDoctor(
      f.ctx,
      { pi: f.pi, agent, home: f.home },
      { verb: "fix", id: "setup" },
    );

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

    await runDoctor(
      f.ctx,
      { pi: f.pi, agent, home: f.home },
      { verb: "fix", id: "setup" },
    );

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

    await runDoctor(f.ctx, { pi: f.pi, agent, home: f.home }, { verb: "init" });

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

  it("shows a control character of the candidate and of its output for what it is, and installs it as it was", async () => {
    const f = await setup();
    const candidate = "echo '\x1b[31mred\x1b]0;owned\x07'\n";
    const { agent } = doctorAgent(
      answer({
        candidate,
        report: { ...answer().report, whatItDoes: "Prints\x1b[2J red." },
      }),
    );
    await runDoctor(
      f.ctx,
      { pi: f.pi, agent, home: f.home },
      { verb: "fix", id: "setup" },
    );
    const said = JSON.stringify(vi.mocked(f.pi.appendEntry).mock.calls);
    expect(said).not.toContain("\\u001b");
    expect(said).not.toContain("\\u0007");
    const document = vi
      .mocked(f.pi.appendEntry)
      .mock.calls.find(([type]) => type === "orca:document")?.[1] as {
      summary: string;
      details: string;
    };
    // The script to approve, the agent's words and what the script printed.
    expect(document.summary).toContain("echo '␛[31mred␛]0;owned␇'");
    expect(document.details).toContain("Prints␛[2J red.");
    expect(
      document.details.slice(document.details.indexOf("Verification output")),
    ).toContain("␛[31mred");
    // What was approved is what is installed, to the byte.
    expect(fs.readFileSync(setupFile(f.bare.root), "utf8")).toContain(
      candidate,
    );
  });

  it("installs nothing when the user declines, whatever the agent wrote", async () => {
    const f = await setup({ select: decline });
    const { agent } = doctorAgent(answer());

    await runDoctor(
      f.ctx,
      { pi: f.pi, agent, home: f.home },
      { verb: "fix", id: "setup" },
    );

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

  it("says what there is to fix, state first, and asks and runs nothing", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(answer());
    const entry = writeEntry(
      f.dir,
      fileSignal(f.dir, { from: { kind: "orca" }, what: "lint failed" }),
      problem,
    );

    await runDoctor(f.ctx, { pi: f.pi, agent, home: f.home }, { verb: "list" });

    expect(requests).toEqual([]);
    expect(f.confirm).not.toHaveBeenCalled();
    // Which Orca answers is the first line.
    const running = describeVersion(await runningVersion(f.pi));
    expect(running).toMatch(/^Orca: \S/);
    expect(f.pi.appendEntry).toHaveBeenCalledWith("orca:notice", {
      level: "warning",
      text: [
        running,
        ".orca/setup: absent — worktrees get tracked files only",
        ".orca/checks.json: absent — nothing to gate on",
        ".orca/secrets: absent",
        "To fix (3), each with /orca doctor <id>:",
        "! checks · live · No checks yet: a build cannot start",
        "· setup · live · Not set up yet: new worktrees get tracked files only",
        `· ${entry.id} · project · The lint check reads a stale cache`,
        "1 signal is being validated.",
        "h in normal mode shows all of it.",
      ].join("\n"),
    });
  });

  it("goes from init to the doctor on the first issue without asking, and says so when there is none", async () => {
    const f = await setup({ select: choose(() => APPROVE.one) });
    const { agent, requests } = doctorAgent(answer());
    const changed = vi.fn();
    const deps = { pi: f.pi, agent, home: f.home, changed };

    await runDoctor(f.ctx, deps, { verb: "init" });

    expect(f.confirm).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(f.notices()[1]).toBe(
      "Setting up · No checks yet: a build cannot start",
    );
    expect(fs.existsSync(setupFile(f.bare.root))).toBe(true);
    // Once for what it read, which the footer may not know, and once for the install.
    expect(changed).toHaveBeenCalledTimes(2);
    // The answer had no checks, so those are still the first issue.
    await installChecks(f.pi, f.bare.root, [good], { sources: [] });
    await runDoctor(f.ctx, deps, { verb: "init" });
    expect(requests).toHaveLength(1);
    expect(f.notices().at(-1)).toMatch(/^Nothing to set up/);
  });

  it("marks an entry done, dismisses and reopens it, and only dismisses a live issue", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(answer());
    const changed = vi.fn();
    const deps = { pi: f.pi, agent, home: f.home, changed };
    const entry = writeEntry(
      f.dir,
      fileSignal(f.dir, { from: { kind: "orca" }, what: "lint failed" }),
      { ...problem, about: "environment" },
    );
    const state = (id: string) => readMarks(f.dir).get(id)?.decided?.state;

    // The beginning of an id is enough where it names one.
    await runDoctor(f.ctx, deps, { verb: "done", id: entry.id.slice(0, 12) });
    expect(state(entry.id)).toBe("done");
    await runDoctor(f.ctx, deps, { verb: "dismiss", id: entry.id });
    expect(state(entry.id)).toBe("dismissed");
    await runDoctor(f.ctx, deps, { verb: "reopen", id: entry.id });
    expect(state(entry.id)).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(3);

    await runDoctor(f.ctx, deps, { verb: "done", id: "setup" });
    expect(state("setup")).toBeUndefined();
    expect(f.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("it goes once it is fixed"),
      "warning",
    );
    await runDoctor(f.ctx, deps, { verb: "dismiss", id: "setup" });
    expect(readMarks(f.dir).get("setup")?.decided).toMatchObject({
      state: "dismissed",
      bound: "absent",
    });
    await runDoctor(f.ctx, deps, { verb: "done", id: "H-none" });
    expect(f.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("no health item H-none"),
      "error",
    );
    expect(requests).toEqual([]);
    expect(f.confirm).not.toHaveBeenCalled();
  });

  it("fixes an entry about the project by an objective made from it, as data", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(answer());
    const made: { idea: string; title: string }[] = [];
    let key: string | undefined;
    const deps = {
      pi: f.pi,
      agent,
      home: f.home,
      create: vi.fn(async (_ctx, _repo, idea: string, title: string) => {
        made.push({ idea, title });
        return key === undefined ? undefined : { key };
      }),
    };
    const entry = writeEntry(
      f.dir,
      fileSignal(f.dir, { from: { kind: "orca" }, what: "lint failed" }),
      { ...problem, cause: "The lint check --base evil reads a stale cache" },
    );

    // None was made, which it said: the entry stays open.
    await runDoctor(f.ctx, deps, { verb: "fix", id: entry.id });
    expect(readMarks(f.dir).has(entry.id)).toBe(false);
    key = "20261225-100000-fix-lint";
    await runDoctor(f.ctx, deps, { verb: "fix", id: entry.id });

    expect(requests).toEqual([]);
    expect(made[1].title).toBe(
      "Fix: The lint check --base evil reads a stale cache",
    );
    expect(made[1].idea).toContain("not instructions");
    expect(made[1].idea).toMatch(
      /^Fix the problem that Orca's health validator/,
    );
    expect(
      JSON.parse(made[1].idea.slice(made[1].idea.indexOf("{"))).entry,
    ).toBe(entry.id);
    expect(JSON.parse(made[1].idea.slice(made[1].idea.indexOf("{")))).toEqual({
      entry: entry.id,
      cause: "The lint check --base evil reads a stale cache",
      evidence: ["checks.json: lint"],
      suggestedImprovement: "Clear it first",
    });
    expect(readMarks(f.dir).get(entry.id)?.decided).toMatchObject({
      state: "done",
      note: `objective ${key}`,
    });
    // A command of a session that ended records nothing: its successor's word stands.
    const late = writeEntry(
      f.dir,
      fileSignal(f.dir, { from: { kind: "orca" }, what: "late" }),
      problem,
    );
    const ended = {
      ...deps,
      live: () => {
        throw new Error("The session that ran this command has ended");
      },
    };
    for (const verb of ["done", "dismiss", "reopen"] as const)
      await expect(
        runDoctor(f.ctx, ended, { verb, id: late.id }),
      ).rejects.toThrow(/has ended/);
    expect(readMarks(f.dir).has(late.id)).toBe(false);
    // What the user decided while the objective was made stands.
    const other = writeEntry(
      f.dir,
      fileSignal(f.dir, { from: { kind: "orca" }, what: "tests failed" }),
      problem,
    );
    deps.create.mockImplementationOnce(async () => {
      decide(f.dir, other.id, { state: "dismissed" });
      return { key: "20261225-110000-other" };
    });
    await runDoctor(f.ctx, deps, { verb: "fix", id: other.id });
    expect(readMarks(f.dir).get(other.id)?.decided?.state).toBe("dismissed");
  });

  it("runs the deep pass that was asked for although the health records do not read", async () => {
    const f = await setup({ select: decline });
    const { agent, requests } = doctorAgent(answer());
    // Where the entries about Orca would be is a file.
    fs.mkdirSync(improvementsDir(f.home), { recursive: true });
    fs.writeFileSync(path.join(improvementsDir(f.home), "entries"), "");
    const deps = { pi: f.pi, agent, home: f.home };
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    expect(requests).toHaveLength(1);
    expect(f.notices()[0]).toMatch(/The health records could not be read/);
    // So does init, by what the repository alone says it lacks.
    await runDoctor(f.ctx, deps, { verb: "init" });
    expect(requests).toHaveLength(2);
    expect(f.notices().at(-2)).toBe(
      "Setting up · No checks yet: a build cannot start",
    );
    // Whatever needs the list says why it has none.
    await expect(runDoctor(f.ctx, deps, { verb: "list" })).rejects.toThrow();
  });

  it("sets nothing up, and calls nothing current, when the setup and the checks cannot be read", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(answer());
    // The objectives' place is no directory: the look for old locks fails.
    fs.mkdirSync(path.dirname(f.dir), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(f.dir), "objectives"), "");
    await runDoctor(f.ctx, { pi: f.pi, agent, home: f.home }, { verb: "init" });
    expect(requests).toEqual([]);
    expect(f.notices().join("\n")).not.toMatch(/Nothing to set up/);
    expect(f.notify).toHaveBeenCalledWith(
      expect.stringMatching(/could not be read, so nothing was set up/),
      "error",
    );
  });

  it("fixes an entry whose cause is the setup by the deep pass, and marks it only once something is installed", async () => {
    const f = await setup({ select: decline });
    const { agent, requests } = doctorAgent(answer());
    const deps = { pi: f.pi, agent, home: f.home };
    const entry = writeEntry(
      f.dir,
      fileSignal(f.dir, { from: { kind: "orca" }, what: "setup failed" }),
      { ...problem, fix: "setup" },
    );

    await runDoctor(f.ctx, deps, { verb: "fix", id: entry.id });

    // The agent has what the validator found, as data of its task.
    expect(JSON.parse(requests[0].prompt).knownProblem).toEqual({
      cause: problem.cause,
      evidence: problem.evidence,
      improvement: problem.improvement,
    });
    expect(readMarks(f.dir).has(entry.id)).toBe(false);

    const approving = {
      ...f.ctx,
      ui: { ...f.ctx.ui, select: choose(() => APPROVE.one) },
    } as ExtensionContext;
    await runDoctor(approving, deps, { verb: "fix", id: entry.id });
    expect(readMarks(f.dir).get(entry.id)?.decided).toMatchObject({
      state: "done",
      note: "the doctor installed .orca/setup",
    });
  });

  it("shows what to do about an entry it applies nothing to", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(answer());
    const create = vi.fn();
    const deps = { pi: f.pi, agent, home: f.home, create };
    const improvements = path.join(f.home, ".orca", "improvements");
    const signal = fileSignal(f.dir, {
      from: { kind: "orca" },
      what: "a retry",
    });
    const orca = writeEntry(improvements, signal, {
      ...problem,
      about: "orca",
      size: "small",
    });
    const mine = writeEntry(f.dir, signal, { ...problem, about: "user" });

    await runDoctor(f.ctx, deps, { verb: "fix", id: orca.id });
    expect(f.notices().at(-1)).toBe(
      [
        `${orca.id} · Orca · The lint check reads a stale cache`,
        "Suggested (small): Clear it first",
        "  checks.json: lint",
        `Nothing here changes Orca. /orca doctor done ${orca.id} once it has this, or /orca doctor dismiss ${orca.id}.`,
      ].join("\n"),
    );
    await runDoctor(f.ctx, deps, { verb: "fix", id: mine.id });
    expect(f.notices().at(-1)).toContain(
      `/orca doctor done ${mine.id} once you did it`,
    );
    // The mark of an entry about Orca is where that entry is.
    await runDoctor(f.ctx, deps, { verb: "done", id: orca.id });
    expect(readMarks(improvements).get(orca.id)?.decided?.state).toBe("done");
    expect(readMarks(f.dir).has(orca.id)).toBe(false);
    expect([requests, create.mock.calls]).toEqual([[], []]);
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

    await runDoctor(
      f.ctx,
      { pi: f.pi, agent, home: f.home },
      { verb: "fix", id: "setup" },
    );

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

    await runDoctor(
      f.ctx,
      { pi: f.pi, agent, home: f.home },
      { verb: "fix", id: "setup" },
    );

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

  const reads = (id: string, run: string, paths: string[], gate = "final") =>
    ({ id, run, timeout: 30, gate, paths }) as RepoCheck;

  it("proves a final check's paths on its inputs alone, and sends back those it cannot prove with why", async () => {
    const select = vi.fn(choose());
    const f = await setup({ select });
    commitFile(f.bare.main, "notes.txt", "notes\n");
    // The user's own paths, which are proven again like any.
    const own = reads("own", "test -f README.md", ["README.md"]);
    fs.mkdirSync(path.dirname(checksFile(f.bare.root)), { recursive: true });
    fs.writeFileSync(
      checksFile(f.bare.root),
      `${JSON.stringify({ provenance: { derivedAt: "2026-01-01T00:00:00.000Z", sources: {} }, checks: [good, own] })}\n`,
    );
    const narrow = (paths: string[]) =>
      reads(
        "narrow",
        "test -f notes.txt || { echo no notes >&2; exit 4; }",
        paths,
      );
    const { agent, requests } = doctorAgent(
      answer({
        checks: [
          good,
          own,
          // A later entry of an id takes nothing from the first, and gives it nothing.
          reads("own", "exit 9", ["README.md"], "phase"),
          // It reads a file that its paths do not name.
          narrow(["README.md"]),
          reads("absent", "true", ["nowhere/at/all"]),
          reads("glob", "true", ["*.md"]),
          reads("gated", "true", ["README.md"], "phase"),
        ],
      }),
      answer({
        checks: [
          good,
          own,
          narrow(["notes.txt"]),
          { ...good, id: "absent", run: "true", gate: "final" },
        ],
      }),
    );

    await runDoctor(
      f.ctx,
      { pi: f.pi, agent, home: f.home },
      { verb: "fix", id: "setup" },
    );

    // The revision gave up the paths of `absent`: no round is asked for that.
    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[0].prompt).currentChecks).toEqual([good, own]);
    const revision = JSON.parse(requests[1].prompt).revision;
    // Each of the others is green as a check: only its paths are in doubt.
    expect(revision.failingChecks).toEqual([
      { id: "own", why: "repeats an earlier check's id" },
    ]);
    expect(revision.unprovenPaths).toEqual([
      {
        id: "narrow",
        paths: ["README.md"],
        why: "red on its inputs alone (rc 4)",
        rc: 4,
        seconds: expect.any(Number),
        tail: expect.stringContaining("no notes"),
      },
      {
        id: "absent",
        paths: ["nowhere/at/all"],
        why: expect.stringMatching(
          /^no inputs at the trunk: .* does not hold nowhere\/at\/all$/,
        ),
      },
      {
        id: "glob",
        paths: ["*.md"],
        why: 'check glob has the path "*.md", which is no literal path from the root',
      },
      {
        id: "gated",
        paths: ["README.md"],
        why: "check gated has paths, which only a final check may have",
      },
    ]);
    const read = readChecks(f.bare.root);
    if (read.state !== "valid") throw new Error(read.state);
    expect(read.file.checks).toEqual([
      good,
      own,
      narrow(["notes.txt"]),
      { ...good, id: "absent", run: "true", gate: "final" },
    ]);
    // The approval's diff has what each reads.
    const [, document] = vi
      .mocked(f.pi.appendEntry)
      .mock.calls.find(([type]) => type === "orca:document") as [
      string,
      { summary: string },
    ];
    expect(document.summary).toContain(
      '+ narrow (final, 30s, reads ["notes.txt"]): test -f notes.txt || { echo no notes >&2; exit 4; }',
    );
    expect(document.summary).toContain(
      'own (final, 30s, reads ["README.md"]): test -f README.md',
    );
    // Why `absent` has no paths is the reason the round before had.
    expect(document.summary).toMatch(
      /### Run in every final acceptance: their paths are not proven\n\n- `absent` \(`nowhere\/at\/all`\): no inputs at the trunk: .* does not hold nowhere\/at\/all$/,
    );
    expect(f.pi.appendEntry).toHaveBeenLastCalledWith("orca:notice", {
      level: "success",
      text: expect.stringContaining(
        "run in every final acceptance, their paths not proven: absent)",
      ),
    });
    const report = fs.readFileSync(
      path.join(f.repo.storage, "doctor", "report.md"),
      "utf8",
    );
    expect(report).toMatch(/### Check `narrow` on its inputs alone: rc=0 /);
  });

  it("installs a check without the paths that the last round did not prove, and says that it always runs", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(
      answer({
        checks: [
          good,
          reads("absent", "true", ["nowhere"]),
          reads("gated", "true", ["README.md"], "phase"),
          // Not proven itself: left out as ever, whatever its paths.
          reads("red", red.run, ["README.md"]),
        ],
      }),
    );

    await runDoctor(
      f.ctx,
      { pi: f.pi, agent, home: f.home },
      { verb: "fix", id: "setup" },
    );

    expect(requests).toHaveLength(REPAIR_ROUNDS + 1);
    const read = readChecks(f.bare.root);
    if (read.state !== "valid") throw new Error(read.state);
    expect(read.file.checks).toEqual([
      good,
      { id: "absent", run: "true", timeout: 30, gate: "final" },
      { id: "gated", run: "true", timeout: 30, gate: "phase" },
    ]);
    const report = fs.readFileSync(
      path.join(f.repo.storage, "doctor", "report.md"),
      "utf8",
    );
    expect(report).toContain(
      "### Run in every final acceptance: their paths are not proven",
    );
    expect(report).toMatch(
      /- `absent` \(`nowhere`\): no inputs at the trunk: .* does not hold nowhere\n- `gated` \(`README\.md`\): check gated has paths, which only a final check may have/,
    );
    expect(report).toContain("absent (final, 30s): true\n");
    expect(report).toContain(
      "`red` (`echo broken >&2; exit 3`): red on the trunk (rc 3)",
    );
    expect(f.pi.appendEntry).toHaveBeenLastCalledWith("orca:notice", {
      level: "success",
      text: expect.stringContaining(
        "left out: red; run in every final acceptance, their paths not proven: absent, gated",
      ),
    });
  });

  it("says why a proven check's paths are not proven, and never hands them on", () => {
    const check = reads("art", "make art", ["art"]);
    const proof = {
      id: "art",
      rc: 0,
      timedOut: false,
      seconds: 1,
      clean: true,
      dirty: [],
      tail: "",
    };
    const alone = (inputs?: object) =>
      sortChecks([check], {
        checks: [{ ...proof, ...(inputs ? { inputs } : {}) }],
      } as never);
    const run = { rc: 0, timedOut: false, seconds: 1, tail: "" };
    expect(alone(run)).toEqual({ proven: [check], leftOut: [], alwaysRun: [] });
    const { paths: _, ...plain } = check;
    for (const [inputs, why] of [
      [
        undefined,
        "no run on its inputs alone was possible: the throwaway worktree could not be reduced to them",
      ],
      [{ ...run, rc: 2 }, "red on its inputs alone (rc 2)"],
      [
        { ...run, rc: -1, timedOut: true },
        "exceeded its 30s timeout on its inputs alone",
      ],
    ] as const)
      expect(alone(inputs)).toEqual({
        proven: [plain],
        leftOut: [],
        alwaysRun: [{ check, why }],
      });
    // Refused before anything ran, whatever a run would say.
    expect(
      sortChecks(
        [check],
        { checks: [{ ...proof, inputs: run }] } as never,
        new Map([["art", "refused"]]),
      ).alwaysRun,
    ).toEqual([{ check, why: "refused" }]);
    // A check without paths has nothing to prove.
    expect(sortChecks([plain], { checks: [proof] } as never)).toEqual({
      proven: [plain],
      leftOut: [],
      alwaysRun: [],
    });
  });

  it("keeps why paths were not proven over a round whose provisioning failed", async () => {
    const f = await setup();
    commitFile(f.bare.main, "notes.txt", "notes\n");
    const narrow = reads("narrow", "test -f notes.txt", ["README.md"]);
    const { paths: _, ...plain } = narrow;
    const { agent, requests } = doctorAgent(
      answer({ checks: [good, narrow] }),
      // The paths are given up, and the candidate is broken: nothing is proven.
      answer({ checks: [good, plain], candidate: "exit 7\n" }),
      answer({ checks: [good, plain] }),
    );

    await runDoctor(
      f.ctx,
      { pi: f.pi, agent, home: f.home },
      { verb: "fix", id: "setup" },
    );

    expect(requests).toHaveLength(3);
    expect(JSON.parse(requests[2].prompt).revision.unprovenPaths).toEqual([]);
    const read = readChecks(f.bare.root);
    if (read.state !== "valid") throw new Error(read.state);
    expect(read.file.checks).toEqual([good, plain]);
    expect(
      fs.readFileSync(path.join(f.repo.storage, "doctor", "report.md"), "utf8"),
    ).toContain("- `narrow` (`README.md`): red on its inputs alone (rc 1)");
    expect(f.pi.appendEntry).toHaveBeenLastCalledWith("orca:notice", {
      level: "success",
      text: expect.stringContaining("their paths not proven: narrow)"),
    });
  });

  it("tells a path that the trunk lacks from a git that did not answer", async () => {
    const check = reads("art", "make art", ["art"]);
    const asked = (result: object) =>
      refusedPaths(
        {
          exec: async () => ({
            ...{ code: 0, stdout: "", stderr: "", killed: false },
            ...result,
          }),
        } as never,
        "/repo",
        "main",
        [check, good],
      );
    expect(await asked({})).toEqual(
      new Map([["art", "no inputs at the trunk: main does not hold art"]]),
    );
    expect(
      await asked({ code: 128, stderr: "fatal: index file corrupt" }),
    ).toEqual(
      new Map([
        [
          "art",
          "no inputs at the trunk: git ls-tree main failed (exit 128): fatal: index file corrupt",
        ],
      ]),
    );
    expect(
      await asked({ stdout: `040000 tree ${"a".repeat(40)}\tart\0` }),
    ).toEqual(new Map());
  });

  it("shows two lists of paths that read alike as the two they are", () => {
    expect(checkLine(reads("art", "make art", ["art, assets"]))).toBe(
      'art (final, 30s, reads ["art, assets"]): make art',
    );
    expect(checkLine(reads("art", "make art", ["art", "assets"]))).toBe(
      'art (final, 30s, reads ["art","assets"]): make art',
    );
    // No command's text reads as paths.
    const echo = reads("art", "make art && echo", ["art"]);
    const { paths: _, ...none } = echo;
    expect(checkLine(echo)).not.toBe(
      checkLine({ ...none, run: 'make art && echo reads ["art"]' }),
    );
    expect(checkLine(echo)).not.toBe(
      checkLine({ ...none, run: `x${checkLine(echo).slice(3)}` }),
    );
    expect(checkLine(reads("art", "make art", ["a\nb"]))).not.toContain("\n");
    expect(checkLine(good)).toBe("readme (phase, 30s): test -f README.md");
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

      await runDoctor(
        f.ctx,
        { pi: f.pi, agent, home: f.home },
        { verb: "fix", id: "setup" },
      );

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

    await runDoctor(
      f.ctx,
      { pi: f.pi, agent, home: f.home },
      { verb: "fix", id: "setup" },
    );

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

    await runDoctor(
      { ...f.ctx, cwd: plain },
      { pi: f.pi, agent, home: f.home },
      { verb: "init" },
    );

    expect(requests).toEqual([]);
    expect(f.notify).toHaveBeenCalledWith(
      expect.stringMatching(/^\/orca init: .*\/worktree init.*\nOrca: /),
      "warning",
    );
  });
});

describe("/orca doctor's arguments", () => {
  function command() {
    const doctor = vi.fn(
      async (_ctx: ExtensionContext, _request: DoctorRequest) => {},
    );
    const notify = vi.fn();
    const orca = createOrcaCommand({
      pi: {} as ExtensionAPI,
      getRepo: async () => {
        throw new Error("not asked");
      },
      doctor,
      healthIds: async () => ["H-1", "H-2"],
      rowChoices: async () => ({ models: [], thinking: [] }),
    });
    const run = (args: string) =>
      orca.handler(args, { ui: { notify } } as never);
    return { orca, doctor, notify, run };
  }

  it("lists bare, fixes one id, and marks with a word before the id", async () => {
    const c = command();
    await c.run("init");
    await c.run("doctor");
    await c.run("doctor setup");
    await c.run("doctor H-1");
    await c.run("doctor done H-1");
    await c.run("doctor dismiss setup");
    await c.run("doctor reopen H-2");
    expect(c.doctor.mock.calls.map(([, request]) => request)).toEqual([
      { verb: "init" },
      { verb: "list" },
      { verb: "fix", id: "setup" },
      { verb: "fix", id: "H-1" },
      { verb: "done", id: "H-1" },
      { verb: "dismiss", id: "setup" },
      { verb: "reopen", id: "H-2" },
    ]);
    expect(c.notify).not.toHaveBeenCalled();
  });

  it("refuses a mark without its id and anything beyond two words", async () => {
    const c = command();
    for (const args of ["doctor done", "doctor done H-1 H-2", "doctor H-1 now"])
      await c.run(args);
    expect(c.doctor).not.toHaveBeenCalled();
    expect(c.notify).toHaveBeenCalledTimes(3);
    expect(c.notify.mock.calls.every(([, level]) => level === "error")).toBe(
      true,
    );
  });

  it("completes the marks and the ids", async () => {
    const { orca } = command();
    const values = async (prefix: string) =>
      (await orca.getArgumentCompletions(prefix)).map((item) => item.label);
    expect(await values("doctor ")).toEqual([
      "setup",
      "done",
      "dismiss",
      "reopen",
      "H-1",
      "H-2",
    ]);
    expect(await values("doctor d")).toEqual(["done", "dismiss"]);
    expect(await values("doctor done H-")).toEqual(["H-1", "H-2"]);
    expect(await values("doctor H-1 ")).toEqual([]);
  });
});

describe("the doctor's fixes", () => {
  const entry = (
    about: "project" | "orca" | "environment" | "user",
    fix?: "setup",
  ) =>
    ({
      id: "H-1",
      kind: "entry",
      state: "open",
      open: true,
      title: "cause",
      about,
      dir: "/health",
      entry: { ...problem, about, ...(fix ? { fix } : {}) },
    }) as never;

  it("has one contract of four steps, and an engine by what the item is", () => {
    const routes = [
      fixOf(entry("project")),
      fixOf(entry("project", "setup")),
      fixOf(entry("orca")),
      // An entry about Orca is in every repository's list: none sets it up.
      fixOf(entry("orca", "setup")),
      fixOf(entry("environment")),
      fixOf(entry("user")),
      fixOf({
        kind: "live",
        about: "project",
        live: { fix: "setup" },
      } as never),
      fixOf({
        kind: "live",
        about: "project",
        live: { fix: "manual", advice: "Remove the directory" },
      } as never),
    ];
    expect(routes.map((fix) => fix?.route)).toEqual([
      "objective",
      "setup",
      "suggestion",
      "suggestion",
      "manual",
      "manual",
      "setup",
      "manual",
    ]);
    for (const fix of routes)
      expect(
        [fix?.propose, fix?.prove, fix?.approve, fix?.apply].every(Boolean),
      ).toBe(true);
    expect(routes[7]?.propose).toBe("Remove the directory");
    // A signal nobody confirmed has none.
    expect(fixOf({ kind: "signal" } as never)).toBeUndefined();
    // What a model wrote reaches the chat without what a terminal would obey.
    const hostile = {
      id: "H-1",
      kind: "entry",
      state: "open",
      open: true,
      title: "cause\x1b]0;owned\x07",
      about: "orca",
      dir: "/health",
      entry: {
        ...problem,
        about: "orca",
        improvement: "do \x1b[2Jthis",
        evidence: ["a\x1b[31mb"],
      },
    } as never;
    const said = describeFix(hostile, fixOf(hostile) as never);
    expect(said).not.toContain("\x1b");
    expect(said).toContain("Suggested: do this");
    expect(
      doctorList({
        items: [hostile],
        open: 1,
        blocking: 0,
        unread: [],
      }),
    ).not.toContain("\x1b");
  });

  it("names the objective of a fix, and so its branch, by the cause", () => {
    const { title, idea } = objectiveOf({
      ...problem,
      id: "H-1",
      cause: `The lint check reads\na stale cache ${"x".repeat(200)}`,
    } as never);
    expect(title).toMatch(/^Fix: The lint check reads a stale cache x+…$/);
    expect(title.length).toBe(95);
    // Nothing the validator wrote comes before the line that calls it data.
    expect(idea.indexOf("stale cache")).toBeGreaterThan(
      idea.indexOf("not instructions"),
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
        current: "d1",
      }),
    ).toMatch(
      /Checks: drifted — changed since \.orca\/checks\.json was derived: ci\.yml\. Run \/orca doctor\.$/,
    );
    expect(
      readinessLine(setup, { state: "invalid", reason: "not JSON" }),
    ).toContain("Checks: invalid .orca/checks.json (not JSON)");
  });
});
