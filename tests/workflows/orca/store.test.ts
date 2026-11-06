import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  entriesSignature,
  event,
  events,
  journalLinesParsed,
  legacyLocks,
  loadManifest,
  type Manifest,
  type Repository,
  type RunEntry,
  runEntries,
  view,
} from "../../../src/workflows/orca/store.ts";
import {
  deadPid,
  plantLegacyLock,
  plantLock,
} from "../../core/execution/fixture.ts";
import { content, fixture, legacyRun, options, runFixture } from "./fixture.ts";

/** Another legacy run, titled `title`. */
function launch(repo: Repository, base: string, title: string): Manifest {
  return legacyRun(repo, { ...content, title }, options(), base);
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
describe("shared feature storage", () => {
  it("fails closed on corruption instead of omitting ready work", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    fs.writeFileSync(
      path.join(f.manifest.directory, "events.jsonl"),
      'not json\n{"partial":',
    );
    expect(() => events(f.manifest.directory)).toThrow("corrupt journal");
  });
});

describe("feature progress projection", () => {
  it("reconstructs item progress and does not attribute an old drain to a new owner", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    event(f.manifest.directory, "owner", { token: "old" });
    event(f.manifest.directory, "cancelling", { owner: "old" });
    event(f.manifest.directory, "drained", { owner: "old", result: "aborted" });
    event(f.manifest.directory, "owner", { token: "new" });
    event(f.manifest.directory, "contract", {
      digest: "spec",
      items: [
        { id: "W1", dependencies: [] },
        { id: "W2", dependencies: ["W1"] },
      ],
    });
    event(f.manifest.directory, "stage", {
      key: "W1/review/round-0",
      stage: "review",
      cwd: "/snapshot",
    });
    event(f.manifest.directory, "item", {
      id: "W2",
      type: "settled",
      status: "blocked",
      detail: "W1",
    });
    const state = view(f.manifest);
    expect(state.cancellation).toBe("none");
    expect(state.items).toMatchObject([
      { id: "W1", stage: "review", dependencies: [] },
      { id: "W2", stage: "blocked", dependencies: ["W1"], blocker: "W1" },
    ]);
  });
  it("keeps heartbeats out of the recent transitions but not the raw tail", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    event(f.manifest.directory, "owner", { token: "t" });
    event(f.manifest.directory, "phase", { phase: "Specification" });
    for (let i = 0; i < 12; i++)
      event(f.manifest.directory, "heartbeat", { token: "t" });
    const state = view(f.manifest);
    expect(state.latest.map((e) => e.type)).toEqual(
      Array(12).fill("heartbeat"),
    );
    expect(state.recent.map((e) => e.type)).toEqual(["owner", "phase"]);
  });
  it("keeps each item's latest retained worktree and branch, never the run's", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    event(f.manifest.directory, "retained-worktree", {
      key: "base",
      cwd: "/wt/base",
      commit: f.manifest.baseCommit,
      branch: null,
    });
    event(f.manifest.directory, "contract", {
      digest: "spec",
      items: [
        { id: "W1", dependencies: [] },
        { id: "W2", dependencies: [] },
      ],
    });
    expect(view(f.manifest).items.map((item) => item.worktree)).toEqual([
      "",
      "",
    ]);
    event(f.manifest.directory, "retained-worktree", {
      key: "W1",
      cwd: "/wt/W1",
      commit: f.manifest.baseCommit,
      branch: "feature/two-files-W1",
    });
    event(f.manifest.directory, "retained-worktree", {
      key: "W1-conflict-0",
      cwd: "/wt/W1-conflict-0",
      commit: f.manifest.baseCommit,
      branch: null,
    });
    event(f.manifest.directory, "retained-worktree", {
      key: "verification-0",
      cwd: "/wt/verification-0",
      commit: f.manifest.baseCommit,
      branch: null,
    });
    expect(view(f.manifest).items).toMatchObject([
      { id: "W1", worktree: "/wt/W1-conflict-0", branch: "" },
      { id: "W2", worktree: "", branch: "" },
    ]);
  });
});

describe("per-run isolation", () => {
  it("lists healthy legacy runs, a torn one among them, beside every kind of broken one, and no objective's", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const base = f.manifest.baseCommit;
    const journal = (m: Manifest) => path.join(m.directory, "events.jsonl");

    const manifest = launch(f.repo, base, "Corrupt manifest");
    fs.writeFileSync(path.join(manifest.directory, "manifest.json"), "{");
    const edited = launch(f.repo, base, "Edited options");
    const file = path.join(edited.directory, "manifest.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(file, "utf8")),
        options: { ...options(), concurrency: 1 },
      }),
    );
    const metadata = launch(f.repo, base, "Corrupt metadata");
    fs.writeFileSync(path.join(metadata.directory, "metadata.json"), "{");
    const middle = launch(f.repo, base, "Corrupt middle line");
    event(middle.directory, "phase", { phase: "Specification" });
    fs.appendFileSync(journal(middle), "not json\n");
    event(middle.directory, "phase", { phase: "Planning" });
    const torn = launch(f.repo, base, "Torn tail");
    event(torn.directory, "phase", { phase: "Specification" });
    fs.appendFileSync(journal(torn), '{"version":1,');
    const control = launch(f.repo, base, "Corrupt control");
    fs.mkdirSync(path.join(control.directory, "control"));
    fs.writeFileSync(path.join(control.directory, "control", "c.json"), "{");
    // An objective's run is no legacy run, and a directory without a
    // manifest is nothing.
    const objective = await runFixture();
    cleanups.push(objective.bare.cleanup);
    fs.cpSync(
      objective.manifest.directory,
      path.join(f.repo.storage, "runs", objective.manifest.id),
      { recursive: true },
    );
    fs.mkdirSync(path.join(f.repo.storage, "runs", "empty"));

    const entries = runEntries(f.repo);
    expect(
      entries.flatMap((e) => (e.kind === "run" ? [e.manifest.id] : [])).sort(),
    ).toEqual([f.manifest.id, torn.id].sort());
    // The torn tail was never acknowledged: the run reads without it.
    expect(view(torn).phase).toBe("Specification");
    const broken = Object.fromEntries(
      entries.flatMap((e) => (e.kind === "broken" ? [[e.key, e]] : [])),
    );
    expect(Object.keys(broken).sort()).toEqual(
      [manifest.id, edited.id, metadata.id, middle.id, control.id].sort(),
    );
    expect(broken[manifest.id]).toMatchObject({ title: manifest.id });
    expect(broken[edited.id]?.reason).toContain("Corrupt launch identity");
    for (const m of [edited, metadata, middle, control])
      expect(broken[m.id]).toMatchObject({ title: m.brief.content.title });
    expect(broken[middle.id]?.reason).toContain("corrupt journal");

    expect(loadManifest(f.repo, f.manifest.id).id).toBe(f.manifest.id);
    expect(loadManifest(f.repo, torn.id).id).toBe(torn.id);
    for (const m of [manifest, edited, metadata, middle, control])
      expect(() => loadManifest(f.repo, m.id)).toThrow();
    expect(() => loadManifest(f.repo, objective.manifest.id)).toThrow(
      "Unknown legacy run",
    );
    // The next append keeps the tail aside and continues the journal.
    event(torn.directory, "phase", { phase: "Planning" });
    expect(view(torn).phase).toBe("Planning");
    expect(
      fs
        .readdirSync(torn.directory)
        .some((name) => name.startsWith("events.jsonl.torn-")),
    ).toBe(true);
  });

  it("lists the locks older builds left at every lock location, and nothing else", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const run = f.manifest.directory;
    const legacy = [
      path.join(run, "owner"),
      path.join(run, "workflow", "lineages", "l1", "owner"),
      path.join(f.repo.storage, "doctor", "owner"),
      path.join(f.repo.commonDir, "orca-checkouts", "abc"),
      path.join(f.repo.commonDir, "orca-integration", "operation-op1.lock"),
    ];
    // An owner.jsonl lock, or a bare directory a crashed mkdir left.
    for (const [index, dir] of legacy.entries()) {
      if (index % 2) fs.mkdirSync(dir, { recursive: true });
      else plantLegacyLock(dir);
    }
    // Not legacy: a v2 lock, a lock's kept artifact, a candidate worktree.
    plantLock(path.join(run, "workflow", "lineages", "l2", "owner"));
    fs.mkdirSync(
      path.join(
        f.repo.commonDir,
        "orca-checkouts",
        "abc.legacy-20260930T000000000Z.lock",
      ),
    );
    fs.mkdirSync(
      path.join(f.repo.commonDir, "orca-integration", "candidate-op1"),
    );
    expect(
      legacyLocks(f.repo)
        .map((lock) => lock.directory)
        .sort(),
    ).toEqual([...legacy].sort());
    expect(
      legacyLocks(f.repo).find((lock) => lock.directory === legacy[0]),
    ).toMatchObject({ pid: 999_999 });
  });
});

describe("cheap reads", () => {
  it("parses an unchanged journal once and an append's line alone", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    for (let i = 0; i < 5; i++)
      event(f.manifest.directory, "phase", { phase: `P${i}` });
    events(f.manifest.directory);
    const parsed = journalLinesParsed();
    const first = events(f.manifest.directory);
    view(f.manifest);
    expect(journalLinesParsed()).toBe(parsed);
    expect(Object.isFrozen(first)).toBe(true);
    event(f.manifest.directory, "phase", { phase: "P5" });
    const grown = events(f.manifest.directory);
    expect(journalLinesParsed()).toBe(parsed + 1);
    expect(grown.map((e) => (e.data as { phase: string }).phase)).toEqual([
      "P0",
      "P1",
      "P2",
      "P3",
      "P4",
      "P5",
    ]);
  });

  it("parses a replaced journal in full and leaves out a torn tail", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const file = path.join(f.manifest.directory, "events.jsonl");
    for (let i = 0; i < 3; i++)
      event(f.manifest.directory, "phase", { phase: `P${i}` });
    events(f.manifest.directory);
    // A rollback's new inode, even one the same length as before.
    const text = fs.readFileSync(file, "utf8");
    fs.writeFileSync(`${file}.tmp`, text.replace("P1", "Q1"));
    fs.renameSync(`${file}.tmp`, file);
    const parsed = journalLinesParsed();
    expect(
      events(f.manifest.directory).map(
        (e) => (e.data as { phase: string }).phase,
      ),
    ).toEqual(["P0", "Q1", "P2"]);
    expect(journalLinesParsed()).toBe(parsed + 3);
    fs.appendFileSync(file, '{"version":1,');
    expect(events(f.manifest.directory)).toHaveLength(3);
    // Completing the tail on the same inode is read as the new line it is.
    fs.appendFileSync(
      file,
      `"at":"2026-09-01T00:00:00.000Z","type":"phase","data":{"phase":"P3"}}\n`,
    );
    expect(
      events(f.manifest.directory).map(
        (e) => (e.data as { phase: string }).phase,
      ),
    ).toEqual(["P0", "Q1", "P2", "P3"]);
  });

  it("reads liveness from the owner lock's beat, never from heartbeats", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const lock = path.join(f.manifest.directory, "owner");
    const token = plantLock(lock, {}, 1000);
    const state = () => view(f.manifest);
    expect(state()).toMatchObject({
      status: "running-recently-observed",
      owner: { token },
    });
    // Its owner, this process, is alive: an old beat is uncertain, not gone.
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(lock, "owner.json"), old, old);
    expect(state().status).toBe("owned-or-uncertain");
    expect(state().lock.reason).toMatch(/has not beaten/);
    // An older build's journaled heartbeat proves nothing.
    event(f.manifest.directory, "heartbeat", { token });
    expect(state().status).toBe("owned-or-uncertain");
    fs.rmSync(lock, { recursive: true });
    plantLock(lock, { pid: await deadPid() });
    expect(state()).toMatchObject({ status: "interrupted", owned: false });
  });

  it("changes its signature with every field the panel renders", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const [entry] = runEntries(f.repo);
    if (entry?.kind !== "run") throw new Error("not a run");
    const base = entriesSignature([entry]);
    expect(entriesSignature(runEntries(f.repo))).toBe(base);
    const state = entry.state;
    const item = {
      id: "W1",
      title: "t",
      stage: "pending",
      dependencies: [],
      findings: 0,
      blocker: "",
      worktree: "",
      branch: "",
    };
    const variants: Array<Partial<typeof state>> = [
      { status: "running-recently-observed" },
      { cancellation: "requested" },
      { phase: "Planning" },
      { items: [item] },
      { resolutions: [{ id: "r", phase: "p", reason: "x", file: "f" }] },
      { outcome: { status: "complete" } },
      { owner: { token: "t" } },
      { latest: [{ version: 1, at: "now", type: "phase", data: {} }] },
      { recent: [{ version: 1, at: "now", type: "phase", data: {} }] },
    ];
    for (const over of variants)
      expect(
        entriesSignature([{ ...entry, state: { ...state, ...over } }]),
      ).not.toBe(base);
    for (const over of [
      { stage: "implement" },
      { findings: 1 },
      { blocker: "b" },
      { worktree: "/w" },
      { branch: "b" },
      { title: "u" },
    ]) {
      const one = [{ ...item }];
      const other = [{ ...item, ...over }];
      expect(
        entriesSignature([{ ...entry, state: { ...state, items: one } }]),
      ).not.toBe(
        entriesSignature([{ ...entry, state: { ...state, items: other } }]),
      );
    }
    expect(entriesSignature([{ ...entry, archived: true }])).not.toBe(base);
    fs.mkdirSync(state.agents, { recursive: true });
    expect(entriesSignature([entry])).not.toBe(base);
    const broken: RunEntry = {
      kind: "broken",
      key: "k",
      title: "t",
      reason: "r",
    };
    expect(entriesSignature([broken])).not.toBe(
      entriesSignature([{ ...broken, title: "u" }]),
    );
    expect(entriesSignature([broken])).not.toBe(
      entriesSignature([{ ...broken, reason: "other" }]),
    );
  });
});
