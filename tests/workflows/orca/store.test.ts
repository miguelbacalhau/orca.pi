import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  briefDigest,
  briefDir,
  briefs,
  event,
  events,
  launchPreparation,
  loadManifest,
  type Manifest,
  preparationDir,
  type Repository,
  runEntries,
  savePreparation,
  view,
} from "../../../src/workflows/orca/store.ts";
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
      '{"partial":',
    );
    expect(() => events(f.manifest.directory)).toThrow("Truncated");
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
  it("lists one healthy run beside every kind of broken one, each with its own paths", async () => {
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
      entries.flatMap((e) => (e.kind === "run" ? [e.manifest.id] : [])),
    ).toEqual([f.manifest.id]);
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
        torn.id,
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
    for (const m of [metadata, middle, torn, control])
      expect(broken[m.id]).toMatchObject({
        title: m.brief.content.title,
        owned: false,
        paths: run(m),
      });
    expect(broken[torn.id]?.reason).toContain("Truncated");
    expect(broken[middle.id]?.reason).toContain("corrupt journal");

    expect(loadManifest(f.repo, f.manifest.id).id).toBe(f.manifest.id);
    for (const m of [unlaunched, reservation, metadata, middle, torn, control])
      expect(() => loadManifest(f.repo, m.id)).toThrow();
  });

  it("marks a broken entry owned while any of its locks exists", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    fs.writeFileSync(path.join(f.manifest.directory, "metadata.json"), "{");
    const owned = () =>
      runEntries(f.repo).find((e) => e.kind === "broken")?.owned;
    expect(owned()).toBe(false);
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
