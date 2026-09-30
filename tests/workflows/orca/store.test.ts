import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  briefDigest,
  briefDir,
  briefs,
  entriesSignature,
  event,
  events,
  journalLinesParsed,
  launchPreparation,
  legacyLocks,
  loadManifest,
  type Manifest,
  preparationDir,
  type Repository,
  type RunEntry,
  requestCancellation,
  runEntries,
  savePreparation,
  view,
} from "../../../src/workflows/orca/store.ts";
import {
  deadPid,
  plantLegacyLock,
  plantLock,
} from "../../core/execution/fixture.ts";
import { content, fixture, options } from "./fixture.ts";

/** Another launched run; without its preparation unless `keep`, as a legacy run has none. */
function launch(
  repo: Repository,
  base: string,
  title: string,
  keep = false,
): Manifest & { preparation: string } {
  const prep = savePreparation(repo, { ...content, title });
  const manifest = launchPreparation(
    repo,
    prep.id,
    briefDigest(prep),
    options(),
    base,
  );
  const preparation = preparationDir(repo, prep.id);
  if (!keep) fs.rmSync(preparation, { recursive: true });
  return { ...manifest, preparation };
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
    fs.writeFileSync(
      path.join(briefDir(f.repo, f.brief.id), "brief.json"),
      "{}",
    );
    expect(() => briefs(f.repo)).toThrow("Corrupt");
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
  it("lists healthy runs, a torn one among them, beside every kind of broken one, each with its own paths", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const base = f.manifest.baseCommit;
    const journal = (m: Manifest) => path.join(m.directory, "events.jsonl");

    // A preparation whose launch never got past launch.json, which is corrupt.
    const unlaunched = launch(f.repo, base, "Corrupt launch", true);
    fs.rmSync(briefDir(f.repo, unlaunched.brief.id), { recursive: true });
    fs.rmSync(unlaunched.directory, { recursive: true });
    fs.writeFileSync(path.join(unlaunched.preparation, "launch.json"), "{");

    const reservation = launch(f.repo, base, "Corrupt reservation");
    fs.writeFileSync(
      path.join(briefDir(f.repo, reservation.brief.id), "reservation.json"),
      "{",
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

    const entries = runEntries(f.repo);
    expect(
      entries.flatMap((e) => (e.kind === "run" ? [e.manifest.id] : [])).sort(),
    ).toEqual([f.manifest.id, torn.id].sort());
    // The torn tail was never acknowledged: the run reads without it.
    expect(view(torn).phase).toBe("Specification");
    expect(requestCancellation(torn)).toBe(
      "The run is interrupted; nothing is running.",
    );
    const broken = Object.fromEntries(
      entries.flatMap((e) => (e.kind === "broken" ? [[e.key, e]] : [])),
    );
    const prepKey = `preparation:${path.basename(unlaunched.preparation)}`;
    const run = (m: Manifest) => [briefDir(f.repo, m.brief.id), m.directory];
    expect(Object.keys(broken).sort()).toEqual(
      [
        prepKey,
        `brief:${reservation.brief.id}`,
        metadata.id,
        middle.id,
        control.id,
      ].sort(),
    );
    expect(broken[prepKey]).toMatchObject({
      title: "Corrupt launch",
      owned: false,
      paths: [unlaunched.preparation],
    });
    expect(broken[`brief:${reservation.brief.id}`]).toMatchObject({
      title: "Corrupt reservation",
      paths: run(reservation),
    });
    for (const m of [metadata, middle, control])
      expect(broken[m.id]).toMatchObject({
        title: m.brief.content.title,
        owned: false,
        paths: run(m),
      });
    expect(broken[middle.id]?.reason).toContain("corrupt journal");

    expect(loadManifest(f.repo, f.manifest.id).id).toBe(f.manifest.id);
    expect(loadManifest(f.repo, torn.id).id).toBe(torn.id);
    for (const m of [unlaunched, reservation, metadata, middle, control])
      expect(() => loadManifest(f.repo, m.id)).toThrow();
    // The next append keeps the tail aside and continues the journal.
    event(torn.directory, "phase", { phase: "Planning" });
    expect(view(torn).phase).toBe("Planning");
    expect(
      fs
        .readdirSync(torn.directory)
        .some((name) => name.startsWith("events.jsonl.torn-")),
    ).toBe(true);
  });

  it("marks a broken entry owned while any of its locks exists", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    fs.writeFileSync(path.join(f.manifest.directory, "metadata.json"), "{");
    const owned = () =>
      runEntries(f.repo).find((e) => e.kind === "broken")?.owned;
    expect(owned()).toBe(false);
    // An older build's lock, a bare directory, counts.
    const lock = path.join(f.manifest.directory, "owner");
    fs.mkdirSync(lock);
    expect(owned()).toBe(true);
    fs.rmdirSync(lock);
    const lineage = path.join(
      f.manifest.directory,
      "workflow",
      "lineages",
      "l1",
      "owner",
    );
    fs.mkdirSync(lineage, { recursive: true });
    expect(owned()).toBe(true);
    // A crashed owner's lock does not count: the next acquirer takes it over.
    fs.rmSync(lineage, { recursive: true });
    plantLock(lock, { pid: await deadPid() });
    expect(owned()).toBe(false);
    plantLock(lineage, { pid: await deadPid() });
    expect(owned()).toBe(false);
  });

  it("lists the locks older builds left at every lock location, and nothing else", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const run = f.manifest.directory;
    const preparations = path.join(f.repo.storage, "preparations");
    const legacy = [
      path.join(run, "owner"),
      path.join(run, "workflow", "lineages", "l1", "owner"),
      path.join(preparations, "preparation-a.lock"),
      path.join(preparations, "preparation-b", "research-owner"),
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

  it("finds a launch that crashed before its run directory existed", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const crashed = launch(f.repo, f.manifest.baseCommit, "Crashed");
    fs.rmSync(crashed.directory, { recursive: true });
    const { preparation: _, ...manifest } = crashed;
    expect(loadManifest(f.repo, crashed.id)).toEqual(manifest);
    expect(fs.existsSync(path.join(crashed.directory, "manifest.json"))).toBe(
      true,
    );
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

  it("reconciles a preparation once it gains a launch.json", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const prep = savePreparation(f.repo, { ...content, title: "Later" });
    const directory = preparationDir(f.repo, prep.id);
    expect(runEntries(f.repo)).toHaveLength(1);
    // Launch, then undo everything but the commit record.
    const manifest = launchPreparation(
      f.repo,
      prep.id,
      briefDigest(prep),
      options(),
      f.manifest.baseCommit,
    );
    fs.rmSync(briefDir(f.repo, manifest.brief.id), { recursive: true });
    fs.rmSync(manifest.directory, { recursive: true });
    expect(fs.existsSync(path.join(directory, "launch.json"))).toBe(true);
    expect(
      runEntries(f.repo).flatMap((e) =>
        e.kind === "run" ? [e.manifest.id] : [],
      ),
    ).toContain(manifest.id);
    // A memoized reconciliation notices its outputs vanishing.
    fs.rmSync(manifest.directory, { recursive: true });
    runEntries(f.repo);
    expect(fs.existsSync(path.join(manifest.directory, "manifest.json"))).toBe(
      true,
    );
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
      stage: "planned",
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
      owned: false,
      paths: [],
    };
    expect(entriesSignature([broken])).not.toBe(
      entriesSignature([{ ...broken, owned: true }]),
    );
    expect(entriesSignature([broken])).not.toBe(
      entriesSignature([{ ...broken, reason: "other" }]),
    );
  });
});
