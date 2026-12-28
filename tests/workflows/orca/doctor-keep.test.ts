import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { afterEach, describe, expect, vi } from "vitest";
import { askedNow, showQuestion } from "../../../src/core/answers/api.ts";
import {
  installSetup,
  parseHeader,
  setupFile,
  splitSetup,
} from "../../../src/core/provision/api.ts";
import {
  checksFile,
  installChecks,
  type RepoCheck,
  readChecks,
} from "../../../src/workflows/orca/checks.ts";
import {
  answerDoctor,
  type DoctorAnswer,
  type DoctorReply,
  recordedCheck,
  runDoctor,
} from "../../../src/workflows/orca/doctor.ts";
import {
  identified,
  readDoctorQuestion,
  writeDoctorQuestion,
} from "../../../src/workflows/orca/doctor-question.ts";
import { readLiveFacts } from "../../../src/workflows/orca/health-live.ts";
import {
  type InstalledFile,
  readInstalled,
  recordInstalled,
  replacedDirectory,
} from "../../../src/workflows/orca/installed.ts";
import type {
  AgentRequest,
  StageRunner,
} from "../../../src/workflows/orca/stage-runner.ts";
import { commitFile, git } from "../../core/worktree/fixture.ts";
import { it } from "../../shard.ts";
import { fixture } from "./fixture.ts";

// A pass asks git dozens of times, and none of these tests is about who owns
// a process: git runs without the gate, the scripts and checks through it.
vi.mock("../../../src/core/execution/api.ts", async (original) => {
  const { gitUngated } = await import("../../core/execution/ungated.ts");
  return gitUngated(await original());
});

/**
 * What a pass does with an installed script and installed checks that are
 * only out of date, and with what the user changed in either.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  showQuestion(undefined);
});

const real = createRequire(import.meta.url)("node:fs") as typeof fs;
/** Has a function of the file system do what `make` makes of it, until the test is over. */
function stub<
  K extends "readFileSync" | "copyFileSync" | "renameSync" | "fsyncSync",
>(name: K, make: (was: (typeof fs)[K]) => unknown): void {
  const was = real[name];
  const put = (value: unknown) => {
    (real as Record<K, unknown>)[name] = value;
    syncBuiltinESMExports();
  };
  put(make(was));
  cleanups.push(() => put(was));
}

const lint: RepoCheck = {
  id: "lint",
  run: "test -f README.md",
  timeout: 30,
  gate: "phase",
};
const e2e: RepoCheck = {
  id: "e2e",
  run: "test -f package.json",
  timeout: 30,
  gate: "final",
};

function answer(overrides: Partial<DoctorAnswer> = {}): DoctorAnswer {
  return {
    outcome: "derived",
    candidate: "echo new\n",
    check: null,
    sources: ["package.json"],
    checks: [lint],
    checkSources: ["package.json"],
    report: {
      whatItDoes: "",
      excluded: "",
      warmCost: "",
      concurrency: "",
      secretsExpected: "",
      openQuestions: "None.",
      checks: "",
    },
    ...overrides,
  };
}
const open = (openQuestions: string) => ({
  ...answer().report,
  openQuestions,
});

const RECORD = 'rc=0 check_rc=0 seconds=3 check="test -f README.md"';

async function setup() {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "orca-keep-home-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  commitFile(f.bare.main, "package.json", "{}\n");
  showQuestion(() => undefined);
  const { root } = f.bare;
  const script = () => fs.readFileSync(setupFile(root), "utf8");
  const requests: AgentRequest[] = [];
  let answers: DoctorAnswer[] = [answer()];
  let meanwhile = () => {};
  const agent: StageRunner = async <T extends TSchema>(
    request: AgentRequest<T>,
  ): Promise<Static<T>> => {
    requests.push(request);
    meanwhile();
    const next = answers.length > 1 ? answers.shift() : answers[0];
    return structuredClone(next) as Static<T>;
  };
  const entries = <T>(type: string) =>
    vi
      .mocked(f.pi.appendEntry)
      .mock.calls.filter(([kind]) => kind === type)
      .map(([, data]) => data as T);
  const deps = { pi: f.pi, agent, home };
  const put = (
    which: InstalledFile,
    install: (before: (text: string) => void) => Promise<unknown>,
  ) =>
    recordInstalled(
      root,
      which,
      (text) => ({ stamped: text, proposed: text }),
      install,
    );
  return {
    ...f,
    root,
    script,
    requests,
    deps,
    task: (i = 0) => JSON.parse(requests[i].prompt),
    answers: (...next: DoctorAnswer[]) => {
      answers = next;
    },
    /** Runs as the agent is asked, before it answers. */
    meanwhile: (run: () => void) => {
      meanwhile = run;
    },
    said: () =>
      entries<{ level: string; text: string; closed: string }>("health:notice"),
    documents: () =>
      entries<{ title: string; summary: string; details: string }>(
        "orca:document",
      ),
    /** Installs a script and checks as an approved proposal does. */
    install: async (
      body = "echo installed\n",
      checks: RepoCheck[] = [lint],
      verified = RECORD,
      sources = ["package.json"],
    ) => {
      await put("setup", (before) =>
        installSetup(f.pi, root, body, {
          sources,
          verified,
          date: new Date("2026-01-02T00:00:00Z"),
          before,
        }),
      );
      await put("checks", (before) =>
        installChecks(f.pi, root, checks, { sources: ["ci.yml"], before }),
      );
    },
    editChecks: (checks: RepoCheck[]) => {
      const read = readChecks(root);
      if (read.state !== "valid") throw new Error(read.state);
      fs.writeFileSync(
        checksFile(root),
        `${JSON.stringify({ ...read.file, checks }, null, 1)}\n`,
      );
    },
    checks: () => {
      const read = readChecks(root);
      if (read.state !== "valid") throw new Error(read.state);
      return read.file.checks;
    },
    /** Moves the script out of date, and the checks with `both`. */
    drift: (both = false) => {
      commitFile(f.bare.main, "package.json", `{"v":"${Math.random()}"}\n`);
      if (both) commitFile(f.bare.main, "ci.yml", `v: ${Math.random()}\n`);
    },
    run: (over: object = {}) =>
      runDoctor(
        f.ctx as ExtensionContext,
        { ...deps, ...over },
        { verb: "fix", id: "setup" },
      ),
    reply: (reply: DoctorReply, over: object = {}) => {
      const question = readDoctorQuestion(f.repo);
      return answerDoctor(
        f.ctx as ExtensionContext,
        { ...deps, ...over },
        f.repo,
        reply,
        question && { question: question.id, words: "yes" },
      );
    },
    facts: async () => {
      const { setup, checks } = await readLiveFacts(f.pi, f.repo);
      return {
        setup: setup.state,
        checks: checks.state,
        edited: [
          "edited" in setup ? setup.edited : undefined,
          "edited" in checks ? checks.edited : undefined,
        ],
      };
    },
  };
}

describe("a setup script that is only out of date", () => {
  it("is kept to the byte when it still works, with new provenance and no agent", async () => {
    const f = await setup();
    await f.install();
    const body = "# mine\necho installed\n\necho more";
    fs.writeFileSync(
      setupFile(f.root),
      `${splitSetup(f.script()).head}${body}`,
    );
    const proposed = readInstalled(f.root, "setup")?.proposed;
    f.drift();
    expect(await f.facts()).toMatchObject({
      setup: "drifted",
      checks: "current",
    });
    await f.run();
    expect(f.requests).toEqual([]);
    expect(f.documents()).toEqual([]);
    expect(splitSetup(f.script()).body).toBe(body);
    const header = parseHeader(f.script());
    expect(header.derivedFrom).toBe("package.json");
    // Tested today, with the very command it was tested with before.
    expect(header.verified).not.toContain("2026-01-02");
    expect(header.verified).toMatch(
      /^\d{4}-\d\d-\d\d rc=0 check_rc=0 seconds=\d+ check="test -f README\.md"$/,
    );
    // What was tested is what is there. What Orca proposed is as it was, so
    // the edit is known to the next pass.
    expect(await f.facts()).toEqual({
      setup: "current",
      checks: "current",
      edited: [false, false],
    });
    expect(readInstalled(f.root, "setup")).toEqual({
      stamped: f.script(),
      proposed,
    });
    expect(f.said()).toHaveLength(1);
    expect(f.said()[0]).toMatchObject({
      level: "success",
      closed:
        "The setup script still works\nIt stays as it is. The checks match the same commit of the main branch, so there is nothing to install.",
      text: expect.stringMatching(
        /ran in \d+ s, and the command that tests it passed: test -f README\.md\./,
      ),
    });
    // Nothing was replaced, so nothing was copied.
    expect(fs.existsSync(replacedDirectory(f.root))).toBe(false);
    // Again and again, the baseline stays.
    f.drift();
    await f.run();
    expect(readInstalled(f.root, "setup")?.proposed).toBe(proposed);
  });

  it("is proven by the checks of each phase where no command is recorded, and by no final check", async () => {
    const ran = path.join(os.tmpdir(), `orca-ran-${process.pid}`);
    cleanups.push(() => fs.rmSync(ran, { force: true }));
    const slow = { ...e2e, run: `echo ran >> '${ran}'` };
    for (const verified of [
      "-",
      'rc=0 check="broken',
      // The recorded command is a final check: it is not run for this.
      `rc=0 check=${JSON.stringify(slow.run)}`,
    ]) {
      const f = await setup();
      await f.install("echo installed\n", [lint, slow], verified);
      f.drift();
      await f.run();
      expect(f.requests).toEqual([]);
      expect(f.said().at(-1)?.text).toContain(
        "and the checks that run after each phase passed.",
      );
      expect((await f.facts()).setup).toBe("current");
      expect(fs.existsSync(ran)).toBe(false);
    }
  });

  it("is not proven by a command that its body names", async () => {
    const f = await setup();
    await f.install();
    const ran = path.join(os.tmpdir(), `orca-body-${process.pid}`);
    cleanups.push(() => fs.rmSync(ran, { force: true }));
    const mine = `cat > /dev/null <<'EOF'\n# derived-from: none.txt\n# verified: local check=${JSON.stringify(`echo ran > '${ran}'`)}\nEOF\n`;
    fs.writeFileSync(setupFile(f.root), mine);
    await f.run();
    expect(fs.existsSync(ran)).toBe(false);
    expect(f.said().at(-1)?.text).toContain(
      "and the checks that run after each phase passed.",
    );
    expect(splitSetup(f.script()).body).toBe(mine);
    // Nor is it made from what its body names.
    expect(parseHeader(f.script()).derivedFrom).toBe("-");
  });

  it("is kept also when it does nothing, and that is enough", async () => {
    const f = await setup();
    await f.install();
    fs.writeFileSync(setupFile(f.root), "#!/bin/bash\n");
    await f.run();
    expect(f.requests).toEqual([]);
    expect(f.script()).toMatch(/^#!\/bin\/bash\n# orca setup/);
    expect(splitSetup(f.script()).body).toBe("");
    expect((await f.facts()).setup).toBe("current");
  });

  it("is kept also when nobody stamped it, and nobody then claims to know its edits", async () => {
    const f = await setup();
    await f.install();
    const mine = "#!/bin/bash -e\n# by hand\necho mine\n";
    fs.writeFileSync(setupFile(f.root), mine);
    expect((await f.facts()).setup).toBe("unstamped");
    await f.run();
    expect(f.requests).toEqual([]);
    expect(splitSetup(f.script()).body).toBe("# by hand\necho mine\n");
    expect(f.script()).toMatch(/^#!\/bin\/bash -e\n# orca setup/);
    expect(await f.facts()).toMatchObject({
      setup: "current",
      edited: [false, false],
    });
    expect(readInstalled(f.root, "setup")).toEqual({ stamped: f.script() });
  });

  it("goes to the agent as before when nothing can tell whether it works", async () => {
    const f = await setup();
    await f.install("echo installed\n", [e2e], "-");
    f.drift();
    const before = f.script();
    await f.run();
    expect(f.requests).toHaveLength(1);
    expect(f.task()).not.toHaveProperty("setupKept");
    expect(f.task()).not.toHaveProperty("setupFailure");
    expect(f.script()).toBe(before);
    expect(readDoctorQuestion(f.repo)).toMatchObject({
      kind: "proposal",
      setup: { candidate: "echo new\n" },
    });
  });

  it("goes to the agent as before when it is a link, or no text", async () => {
    const f = await setup();
    await f.install();
    // The user's own file, which the link only leads to.
    const own = path.join(f.root, "bootstrap.sh");
    fs.renameSync(setupFile(f.root), own);
    fs.symlinkSync(own, setupFile(f.root));
    f.drift();
    const before = f.script();
    await f.run();
    expect(f.requests).toHaveLength(1);
    expect(f.task()).not.toHaveProperty("setupKept");
    expect(fs.readFileSync(own, "utf8")).toBe(before);
    // What is replaced by a yes is the link, and what it led to is copied.
    await f.reply("install-setup");
    expect(fs.readFileSync(own, "utf8")).toBe(before);
    expect(fs.readdirSync(replacedDirectory(f.root))).toHaveLength(1);

    const g = await setup();
    await g.install();
    const bytes = Buffer.concat([
      fs.readFileSync(setupFile(g.root)),
      Buffer.from([0x23, 0x20, 0xff, 0x0a]),
    ]);
    fs.writeFileSync(setupFile(g.root), bytes);
    g.drift();
    await g.run();
    expect(g.requests).toHaveLength(1);
    expect(g.task()).not.toHaveProperty("setupKept");
    expect(fs.readFileSync(setupFile(g.root)).equals(bytes)).toBe(true);
  });

  it("goes to the agent with its failure when it works no more", async () => {
    const f = await setup();
    await f.install("echo 'no such tool' >&2; exit 7\n");
    f.drift();
    const before = f.script();
    await f.run();
    expect(f.script()).toBe(before);
    expect(f.task().setupFailure).toMatchObject({
      check: "test -f README.md",
      verification: { rc: 7, tail: expect.stringContaining("no such tool") },
    });
    expect(f.documents().at(-1)?.title).toBe(
      "Install this setup script and these checks?",
    );
    // A phase check that stands in and fails is named.
    const g = await setup();
    await g.install("true\n", [{ ...lint, run: "exit 4" }], "-");
    g.drift();
    await g.run();
    expect(g.task().setupFailure.failingChecks).toEqual([
      expect.objectContaining({ id: "lint", rc: 4 }),
    ]);
  });

  it("is the agent's to change when it is current, and in a pass that the user answered", async () => {
    const f = await setup();
    await f.install();
    await f.run();
    expect(f.requests).toHaveLength(1);
    expect(f.task()).not.toHaveProperty("setupKept");
    const before = f.script();
    f.drift();
    // The proposal is out of date now: the reply has it worked out again.
    await f.reply("again");
    await vi.waitFor(() => expect(f.requests).toHaveLength(2));
    await vi.waitFor(() => expect(f.documents()).toHaveLength(2));
    expect(f.task(1).userAnswer).toBe("yes");
    expect(f.script()).toBe(before);
  });

  it("is not stamped once it changed while it was tested, and by a stopped run neither", async () => {
    const f = await setup();
    const gate = path.join(f.root, "gate");
    const wait = `touch '${gate}'; while [ -f '${gate}' ]; do sleep 0.05; done\n`;
    await f.install(wait);
    f.drift();
    const testing = f.run();
    await vi.waitFor(() => expect(fs.existsSync(gate)).toBe(true));
    const edited = `${f.script()}echo mine\n`;
    fs.writeFileSync(setupFile(f.root), edited);
    fs.rmSync(gate);
    await expect(testing).rejects.toThrow(
      "The installed setup script (.orca/setup) changed while Orca tested it, so nothing more was written.",
    );
    expect(f.script()).toBe(edited);
    expect(f.requests).toEqual([]);
    // The record is still the one of the install: the edit is known.
    expect((await f.facts()).edited).toEqual([true, false]);

    const scopes = new Set<{ cancel(): void }>();
    const stopped = f.run({ scopes });
    await vi.waitFor(() => expect(fs.existsSync(gate)).toBe(true));
    for (const scope of scopes) scope.cancel();
    await expect(stopped).rejects.toThrow();
    expect(f.script()).toBe(edited);
  });

  it("is not stamped by checks that changed while they tested it", async () => {
    const f = await setup();
    const gate = path.join(f.root, "gate");
    await f.install(
      `touch '${gate}'; while [ -f '${gate}' ]; do sleep 0.05; done\n`,
      [lint],
      "-",
    );
    f.drift();
    const before = f.script();
    const testing = f.run();
    await vi.waitFor(() => expect(fs.existsSync(gate)).toBe(true));
    f.editChecks([{ ...lint, run: "false" }]);
    fs.rmSync(gate);
    await expect(testing).rejects.toThrow(
      "The installed checks file (.orca/checks.json) changed while Orca tested it, so nothing more was written.",
    );
    expect(f.script()).toBe(before);
    expect(f.requests).toEqual([]);
    expect(f.said()).toEqual([]);
  });

  it("is stamped by checks that are a link, which are only read", async () => {
    const f = await setup();
    await f.install("echo installed\n", [lint], "-");
    const own = path.join(f.root, "own.json");
    fs.renameSync(checksFile(f.root), own);
    fs.symlinkSync(own, checksFile(f.root));
    f.drift();
    await f.run();
    expect(f.requests).toEqual([]);
    expect((await f.facts()).setup).toBe("current");
  });

  it("is stamped at the commit it was tested at, wherever the main branch goes meanwhile", async () => {
    const f = await setup();
    const gate = path.join(f.root, "gate");
    await f.install(
      `touch '${gate}'; while [ -f '${gate}' ]; do sleep 0.05; done\n`,
    );
    f.drift();
    const tested = git(f.bare.main, "rev-parse", "HEAD:package.json");
    const testing = f.run();
    await vi.waitFor(() => expect(fs.existsSync(gate)).toBe(true));
    f.drift();
    fs.rmSync(gate);
    await testing;
    expect(parseHeader(f.script()).inspected).toContain(
      `package.json=${tested.slice(0, 12)}`,
    );
    // So the change it was not tested with still counts.
    expect((await f.facts()).setup).toBe("drifted");
  });

  it("is neither tested nor stamped for a session that ended, whatever it had begun", async () => {
    const f = await setup();
    await f.install();
    f.drift();
    const before = f.script();
    const live = () => {
      throw new Error("the session ended");
    };
    await expect(f.run({ live })).rejects.toThrow("the session ended");
    expect(f.script()).toBe(before);
    // As it ends while the agent works, nothing is asked or recorded either.
    f.drift(true);
    let over = false;
    f.meanwhile(() => {
      over = true;
    });
    const said = () => f.said().length + f.documents().length;
    let had = 0;
    await expect(
      f.run({
        live: () => {
          if (over) live();
          had = said();
        },
      }),
    ).rejects.toThrow("the session ended");
    expect(f.requests).toHaveLength(1);
    expect(said()).toBe(had + 1);
    expect(readDoctorQuestion(f.repo)).toBeUndefined();
    expect((await f.facts()).checks).toBe("drifted");
    expect(
      fs.existsSync(path.join(f.repo.storage, "doctor", "report.md")),
    ).toBe(false);
  });

  it("drops the proposal that waited, which was about the script before", async () => {
    const f = await setup();
    await f.install();
    await f.run();
    expect(askedNow()).toBeDefined();
    f.drift();
    await f.run();
    expect(readDoctorQuestion(f.repo)).toBeUndefined();
    expect(askedNow()).toBeUndefined();
  });

  it("leaves a question that another pass asked as this one ended", async () => {
    const f = await setup();
    await f.install();
    await f.run();
    const waited = readDoctorQuestion(f.repo);
    if (waited?.kind !== "proposal") throw new Error("no proposal");
    const { id: _id, ...content } = waited;
    const other = identified({ ...content, at: "2026-12-28T12:00:00.000Z" });
    f.drift(true);
    const owner = path.join(f.repo.storage, "doctor", "owner");
    let put = false;
    await f.run({
      live: () => {
        if (put || f.requests.length < 2 || fs.existsSync(owner)) return;
        put = true;
        writeDoctorQuestion(f.repo, other);
      },
    });
    expect(put).toBe(true);
    expect(f.said().at(-1)?.closed).toMatch(/^The checks passed on the commit/);
    expect(readDoctorQuestion(f.repo)?.id).toBe(other.id);
  });
});

describe("the checks beside a script that is kept", () => {
  it("are all that is proposed and installed", async () => {
    const f = await setup();
    await f.install();
    f.drift(true);
    f.answers(
      answer({
        candidate: "",
        checks: [lint, e2e],
        report: open("The script links no .env.local."),
      }),
    );
    await f.run();
    const kept = f.script();
    expect(f.said().map(({ closed }) => closed)).toEqual([
      "The setup script still works, so it stays as it is\nOrca goes on with the checks.",
    ]);
    expect(f.task()).toMatchObject({
      setupKept: true,
      currentSetup: kept,
      status: { state: "current" },
    });
    const question = readDoctorQuestion(f.repo);
    expect(question).toMatchObject({ kind: "proposal" });
    expect(question).not.toHaveProperty("setup");
    const [document] = f.documents();
    expect(document.title).toBe("Install these checks?");
    // What the agent misses in the script is before the user as they decide.
    expect(document.summary).toMatch(
      /^## Setup script: kept as it is\n\nIt was tested again and still works[\s\S]*### What the setup agent left open\n\nThe script links no \.env\.local\./,
    );
    expect(document.summary).toMatch(
      /Reply to install them, or say what to change\. Nothing is installed until you do\.\n$/,
    );
    await expect(f.reply("install-setup")).rejects.toThrow(
      "Nothing installed: this proposal has no setup script, only checks.",
    );
    await f.reply("install-both");
    expect(f.checks()).toEqual([lint, e2e]);
    expect(f.script()).toBe(kept);
    expect(f.said().at(-1)?.closed).toMatch(/^Installed 2 checks/);
    expect(await f.facts()).toMatchObject({
      setup: "current",
      checks: "current",
    });
  });

  it("are refused once a file that the kept script was made from changed", async () => {
    const f = await setup();
    commitFile(f.bare.main, "tools/bootstrap", "one\n");
    await f.install("echo installed\n", [lint], RECORD, ["tools/bootstrap"]);
    commitFile(f.bare.main, "tools/bootstrap", "two\n");
    f.drift(true);
    f.answers(answer({ checks: [lint, e2e] }));
    await f.run();
    commitFile(f.bare.main, "tools/bootstrap", "three\n");
    await expect(f.reply("install-checks")).rejects.toThrow(
      "the files it was made from changed on the main branch",
    );
    expect(f.checks()).toEqual([lint]);
  });

  it("are refused once the script they were proven beside is another", async () => {
    const f = await setup();
    await f.install();
    f.drift(true);
    f.answers(answer({ checks: [lint, e2e] }));
    await f.run();
    fs.appendFileSync(setupFile(f.root), "echo mine\n");
    await expect(f.reply("install-checks")).rejects.toThrow(
      "the installed setup script (.orca/setup) changed",
    );
    expect(f.checks()).toEqual([lint]);
  });

  it("are stamped again and asked about by nobody when they come out as they are", async () => {
    const f = await setup();
    await f.install("echo installed\n", [lint, e2e]);
    // The user took one out: that is still known afterwards.
    f.editChecks([lint]);
    const proposed = readInstalled(f.root, "checks")?.proposed;
    f.drift(true);
    f.answers(answer({ report: open("Is a database needed?") }));
    await f.run();
    expect(f.documents()).toEqual([]);
    expect(readDoctorQuestion(f.repo)).toBeUndefined();
    expect(f.checks()).toEqual([lint]);
    expect(await f.facts()).toEqual({
      setup: "current",
      checks: "current",
      edited: [false, false],
    });
    expect(readInstalled(f.root, "checks")).toEqual({
      stamped: fs.readFileSync(checksFile(f.root), "utf8"),
      proposed,
    });
    expect(fs.existsSync(replacedDirectory(f.root))).toBe(false);
    // What the agent left open is said all the same.
    expect(f.said().at(-1)).toMatchObject({
      level: "warning",
      closed:
        "The checks passed on the commit of the main branch that was tested, so they stay as they are\nThe setup agent left this open:\n  Is a database needed?",
    });
  });

  it("are asked about when they come out in another order, which they run in", async () => {
    const f = await setup();
    await f.install("echo installed\n", [lint, e2e]);
    f.drift(true);
    f.answers(answer({ checks: [e2e, lint] }));
    await f.run();
    expect(f.checks()).toEqual([lint, e2e]);
    expect(f.documents()).toHaveLength(1);
    await f.reply("install-checks");
    expect(f.checks()).toEqual([e2e, lint]);
    // What was replaced is kept like any other.
    expect(fs.readdirSync(replacedDirectory(f.root))).toHaveLength(1);
  });

  it("are asked about when one that ran beside them was left out", async () => {
    const f = await setup();
    await f.install();
    f.drift(true);
    const before = fs.readFileSync(checksFile(f.root), "utf8");
    // It may have made what the others then needed.
    const build = { ...lint, id: "build", run: "exit 3" };
    f.answers(answer({ checks: [build, lint] }));
    await f.run();
    expect(fs.readFileSync(checksFile(f.root), "utf8")).toBe(before);
    expect(f.documents()).toHaveLength(1);
    expect(f.documents()[0]).toMatchObject({
      title: "Install these checks?",
      summary: expect.stringMatching(/### Left out, and why\n\n- `build`/),
    });
  });

  it("are tested in the order a build runs them, and stay in their own", async () => {
    const f = await setup();
    commitFile(f.bare.main, ".gitignore", "out\n");
    const build = { ...e2e, id: "build", run: "touch out" };
    await f.install("echo installed\n", [build, lint]);
    f.drift(true);
    f.answers(answer({ checks: [build, lint] }));
    await f.run();
    expect(f.documents()).toEqual([]);
    expect(f.checks()).toEqual([build, lint]);
    // What a final check made is not there after a phase.
    const needs = { ...lint, id: "needs", run: "test -f out" };
    await f.install("echo installed\n", [build, needs]);
    f.drift(true);
    f.answers(answer({ checks: [build, needs] }));
    await f.run();
    expect(f.documents()).toHaveLength(1);
    expect(f.documents()[0].summary).toMatch(
      /### Left out, and why\n\n- `needs`/,
    );
  });

  it("are not stamped once they changed while they were tested", async () => {
    const f = await setup();
    await f.install();
    f.drift(true);
    f.meanwhile(() => f.editChecks([lint, e2e]));
    await expect(f.run()).rejects.toThrow(
      "The installed checks file (.orca/checks.json) changed while Orca tested it",
    );
    expect(f.checks()).toEqual([lint, e2e]);
    expect((await f.facts()).checks).toBe("drifted");
  });

  it("are what was tested, and not what an editor saved as they were read", async () => {
    const f = await setup();
    await f.install();
    f.drift(true);
    const owner = path.join(f.repo.storage, "doctor", "owner");
    const file = checksFile(f.root);
    let saved = false;
    stub("readFileSync", (was) => (...args: Parameters<typeof was>) => {
      const read = was(...args);
      if (!saved && args[0] === file && fs.existsSync(owner)) {
        saved = true;
        f.editChecks([lint, e2e]);
      }
      return read;
    });
    await f.run();
    expect(saved).toBe(true);
    expect(f.checks()).toEqual([lint, e2e]);
    expect(f.documents()).toHaveLength(1);
  });

  it("are not stamped beside a script that changed meanwhile", async () => {
    const f = await setup();
    await f.install();
    f.drift(true);
    const before = fs.readFileSync(checksFile(f.root), "utf8");
    f.meanwhile(() => fs.appendFileSync(setupFile(f.root), "echo mine\n"));
    await expect(f.run()).rejects.toThrow(
      "The installed setup script (.orca/setup) changed while Orca tested it",
    );
    expect(fs.readFileSync(checksFile(f.root), "utf8")).toBe(before);
  });

  it("are left alone when none passes, or the kept script fails under them", async () => {
    const f = await setup();
    await f.install();
    f.drift(true);
    f.answers(answer({ checks: [{ ...lint, run: "exit 3" }] }));
    await f.run();
    expect(f.documents()).toEqual([]);
    expect(f.checks()).toEqual([lint]);
    expect(f.said().at(-1)).toMatchObject({
      level: "warning",
      closed:
        "No check could be shown to pass, so none is proposed\nThe installed checks stay as they are.\nLeft out, because it could not be shown to pass: lint.",
    });

    // It worked once and then not again: no repair is asked of the agent.
    const g = await setup();
    const once = path.join(g.root, "once");
    await g.install(`[ ! -f '${once}' ] || exit 5; touch '${once}'\n`);
    g.drift(true);
    await g.run();
    expect(g.requests).toHaveLength(1);
    expect(g.documents()).toEqual([]);
    expect(g.said().at(-1)?.closed).toMatch(
      /^No checks proposed: the setup script passed its test, and then failed when they were tried\nThe script failed with exit code 5/,
    );
  });

  it("are asked about when the agent could not work them out", async () => {
    const f = await setup();
    await f.install();
    f.drift(true);
    f.answers(
      answer({ outcome: "undetermined", report: open("What runs the tests?") }),
    );
    await f.run();
    expect(f.documents().at(-1)).toMatchObject({
      title: "Could not work out the checks of this repository",
      summary: expect.stringMatching(/^What runs the tests\?/),
    });
  });
});

describe("what an install replaces", () => {
  /** Proposes another script and other checks over installed ones. */
  async function proposed() {
    const f = await setup();
    await f.install();
    f.answers(answer({ checks: [lint, e2e] }));
    await f.run();
    return f;
  }
  const files = (f: Awaited<ReturnType<typeof setup>>) =>
    [setupFile(f.root), checksFile(f.root)].map((file) =>
      fs.readFileSync(file, "utf8"),
    );

  it("is copied before anything is replaced, or nothing is", async () => {
    const f = await proposed();
    const before = files(f);
    stub("copyFileSync", (was) => (...args: Parameters<typeof was>) => {
      if (path.basename(String(args[1])).startsWith("checks-"))
        throw new Error("no space");
      return was(...args);
    });
    await expect(f.reply("install-both")).rejects.toThrow(
      /^Nothing was installed: the installed checks could not be copied/,
    );
    expect(files(f)).toEqual(before);
    // The one that was made is of no file that was replaced.
    expect(fs.readdirSync(replacedDirectory(f.root))).toEqual([]);
  });

  it("is what was shown, also when it is saved right after it was copied", async () => {
    const f = await proposed();
    const [, checks] = files(f);
    const edited = `${f.script()}echo mine\n`;
    let saved = false;
    const copied = () =>
      fs.existsSync(replacedDirectory(f.root)) &&
      fs.readdirSync(replacedDirectory(f.root)).length > 0;
    await expect(
      f.reply("install-both", {
        live: () => {
          if (saved || !copied()) return;
          saved = true;
          fs.writeFileSync(setupFile(f.root), edited);
        },
      }),
    ).rejects.toThrow(/^Nothing was installed: the installed setup script/);
    expect(saved).toBe(true);
    expect(files(f)).toEqual([edited, checks]);
    expect(fs.readdirSync(replacedDirectory(f.root))).toEqual([]);
    expect((await f.facts()).edited).toEqual([true, false]);
  });

  it("is named where only the first of two could be replaced", async () => {
    const f = await proposed();
    const [script, checks] = files(f);
    await expect(
      f.reply("install-both", {
        live: () => {
          if (f.script() !== script) throw new Error("the session ended");
        },
      }),
    ).rejects.toThrow(
      /^Only the setup script was installed: the session ended\. The script from before is kept in .*replaced\/setup-/,
    );
    expect(files(f)[1]).toBe(checks);
    expect(fs.readdirSync(replacedDirectory(f.root))).toHaveLength(1);
  });

  it("is installed once it is in place, whatever fails after that", async () => {
    const f = await proposed();
    let there = false;
    stub("renameSync", (was) => (...args: Parameters<typeof was>) => {
      was(...args);
      if (args[1] === checksFile(f.root)) there = true;
    });
    stub("fsyncSync", (was) => (fd: number) => {
      if (!there) return was(fd);
      there = false;
      // And edited at once.
      f.editChecks([e2e]);
      throw new Error("no sync");
    });
    await f.reply("install-checks");
    expect(f.checks()).toEqual([e2e]);
    expect(f.said().at(-1)?.closed).toMatch(/^Installed 2 checks/);
    expect(fs.readdirSync(replacedDirectory(f.root))).toHaveLength(1);
    expect((await f.facts()).edited).toEqual([false, true]);
  });

  it("leaves the checks out once the script it just wrote is another", async () => {
    const f = await proposed();
    const [script, checks] = files(f);
    let edited = false;
    await expect(
      f.reply("install-both", {
        live: () => {
          if (edited || f.script() === script) return;
          edited = true;
          fs.appendFileSync(setupFile(f.root), "exit 1\n");
        },
      }),
    ).rejects.toThrow(
      /^Only the setup script was installed: the installed setup script/,
    );
    expect(edited).toBe(true);
    expect(files(f)[1]).toBe(checks);
  });

  it("leaves checks out that go in alone, beside a script that changed since", async () => {
    const f = await proposed();
    const [, checks] = files(f);
    let looks = 0;
    await expect(
      f.reply("install-checks", {
        // The last look before the write, long after the proposal was judged.
        live: () => {
          if (++looks === 4)
            fs.appendFileSync(setupFile(f.root), "echo mine\n");
        },
      }),
    ).rejects.toThrow(/^Nothing was installed: the installed setup script/);
    expect(files(f)[1]).toBe(checks);
  });
});

describe("what the user changed by hand", () => {
  it("is told to the agent, over a script that was kept and stamped again", async () => {
    const f = await setup();
    const docs: RepoCheck = { ...lint, id: "docs" };
    const mine: RepoCheck = { ...lint, id: "mine" };
    await f.install("echo one\necho two\n", [lint, docs, e2e]);
    fs.writeFileSync(
      setupFile(f.root),
      f.script().replace("echo two\n", "echo mine\n"),
    );
    const longer = { ...lint, timeout: 60 };
    f.editChecks([longer, e2e, mine]);
    // Kept twice, each time with another provenance.
    for (let i = 0; i < 2; i++) {
      f.drift();
      await f.run();
    }
    expect(f.requests).toEqual([]);
    f.answers(
      answer({ candidate: "echo one\necho two\n", checks: [lint, docs] }),
    );
    // Current now, so the user wants it worked out again.
    await f.run();
    expect(f.task().handEdits).toEqual({
      setup: {
        added: ["echo mine"],
        removed: ["echo two"],
        diff: "  echo one\n+ echo mine\n- echo two",
      },
      checks: {
        added: [mine],
        removed: [docs],
        changed: [{ from: lint, to: longer }],
      },
    });
    // The agent undid all of it, and Orca says so before anything else.
    const [document] = f.documents();
    const top = [
      "**This would undo what was changed by hand:**",
      "",
      "- The setup script loses a line that was added: `echo mine`",
      "- The setup script gets back a line that was removed: `echo two`",
      "- A check that was removed comes back: `docs (phase, 30s): test -f README.md`",
      "- A check that was added or changed is not among those proposed: `mine (phase, 30s): test -f README.md`",
      "- A check that was added or changed becomes another: `lint (phase, 60s): test -f README.md` is now `lint (phase, 30s): test -f README.md`",
      "",
      "## Setup script",
    ].join("\n");
    expect(document.summary.slice(0, top.length)).toBe(top);
    expect(document.details.slice(0, top.length)).toBe(top);
    // Said, not refused; and once installed that is what Orca proposed last.
    await f.reply("install-both");
    expect((await f.facts()).edited).toEqual([false, false]);
    await f.run();
    expect(f.task(1).handEdits).toEqual({ setup: "none", checks: "none" });
    expect(f.documents().at(-1)?.summary).toMatch(/^## Setup script/);
  });

  it("is known to every later pass, until the user approves its undoing", async () => {
    const f = await setup();
    const top = () => f.documents().at(-1)?.summary.split("\n## ")[0];
    await f.install("echo one\n", [lint, e2e]);
    fs.appendFileSync(setupFile(f.root), "echo mine\n");
    f.editChecks([lint]);
    // A proposal that honours both. The script goes in alone, then the checks.
    f.answers(answer({ candidate: "echo new\necho mine\n", checks: [lint] }));
    await f.run();
    expect(top()).toMatch(/^## Setup script/);
    await f.reply("install-setup");
    await f.run();
    await f.reply("install-checks");
    // Out of date and stamped again, which is no install.
    f.drift(true);
    await f.run();
    expect(f.task(2)).toMatchObject({ setupKept: true });
    expect(await f.facts()).toEqual({
      setup: "current",
      checks: "current",
      edited: [false, false],
    });
    f.answers(answer({ candidate: "echo new\n", checks: [lint, e2e] }));
    await f.run();
    expect(f.task(3).handEdits).toEqual({
      setup: { added: ["echo mine"], removed: [] },
      checks: { added: [], removed: [e2e], changed: [] },
    });
    expect(top()).toBe(
      [
        "**This would undo what was changed by hand:**",
        "",
        "- The setup script loses a line that was added: `echo mine`",
        "- A check that was removed comes back: `e2e (final, 30s): test -f package.json`",
        "",
      ].join("\n"),
    );
    // Approved for the checks alone: that one is over, and the other is not.
    await f.reply("install-checks");
    f.answers(answer({ candidate: "echo new\n", checks: [lint] }));
    await f.run();
    expect(f.task(4).handEdits).toEqual({
      setup: { added: ["echo mine"], removed: [] },
      checks: "none",
    });
    expect(top()).not.toContain("check");
    await f.reply("install-setup");
    await f.run();
    expect(f.task(5).handEdits).toEqual({ setup: "none", checks: "none" });
    expect(top()).toMatch(/^## Setup script/);
  });

  it("is told of the checks alone where the script is kept", async () => {
    const f = await setup();
    await f.install("echo one\n", [lint, e2e]);
    f.editChecks([lint]);
    fs.appendFileSync(setupFile(f.root), "echo mine\n");
    f.drift(true);
    f.answers(answer({ checks: [lint, e2e] }));
    await f.run();
    expect(f.documents()[0].summary).toMatch(
      /^\*\*This would undo what was changed by hand:\*\*\n\n- A check that was removed comes back: `e2e [^\n]*\n\n## Setup script: kept as it is/,
    );
  });

  it("is unknown, and never none, for what an Orca from before or the plugin installed", async () => {
    const f = await setup();
    await f.install();
    fs.rmSync(path.join(f.repo.storage, "doctor"), { recursive: true });
    expect((await f.facts()).edited).toEqual([undefined, undefined]);
    f.answers(answer({ checks: [lint, e2e] }));
    await f.run();
    expect(f.task().handEdits).toEqual({
      setup: "unknown",
      checks: "unknown",
    });
    const first = f.documents()[0].summary;
    expect(first).toMatch(
      /^\*\*Orca cannot tell what was edited by hand in the installed setup script and checks:\*\* the changes below are where to look\.\n\n## Setup script/,
    );
    // Nothing would change of the two, so there is nothing to look for.
    f.answers(answer({ candidate: "echo installed\n" }));
    await f.run();
    expect(f.documents()[1].summary).toMatch(/^## Setup script/);
    // The same commands under a head of the user's own, which would go.
    fs.writeFileSync(
      setupFile(f.root),
      f.script().replace(/^#!.*\n/, "#!/bin/bash -e\n# ask me first\n"),
    );
    await f.run();
    expect(f.documents()[2].summary).toMatch(
      /^\*\*Orca cannot tell what was edited by hand in the installed setup script:\*\*/,
    );
    expect(f.documents()[2].summary).toContain(
      "\n- #!/bin/bash -e\n- # ask me first\n",
    );
    // A record of another install counts for nothing.
    await f.install();
    fs.writeFileSync(
      setupFile(f.root),
      f.script().replace(/^# orca setup.*$/m, "# orca setup, by a plugin"),
    );
    await f.run();
    expect(f.task(3).handEdits).toEqual({ setup: "unknown", checks: "none" });
  });
});

describe("the command a script was tested with", () => {
  it("is read back to the byte, and only when it reads", () => {
    const command = 'a "b"\n\tc\\d  e';
    expect(
      recordedCheck(`2026-12-28 rc=0 check=${JSON.stringify(command)}`),
    ).toBe(command);
    for (const none of [
      undefined,
      "2026-12-28 -",
      "2026-12-28 rc=0 check_rc=0 seconds=3",
      '2026-12-28 rc=0 check="a',
      '2026-12-28 rc=0 check="a "b" c"',
      '2026-12-28 rc=0 check=" "',
    ])
      expect(recordedCheck(none)).toBeUndefined();
  });
});
