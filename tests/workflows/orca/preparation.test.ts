import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  briefDigest,
  briefDir,
  briefs,
  launchPreparation,
  loadManifest,
  loadPreparation,
  preparationDir,
  preparationLaunch,
  savePreparation,
} from "../../../src/workflows/orca/store.ts";
import { deadPid, plantLock } from "../../core/execution/fixture.ts";
import { content, fixture, healthyRuns, options } from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe("preparation launch transaction", () => {
  it("keeps interview records private until final approval, with distinct identities", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const prep = savePreparation(f.repo, content);
    const revised = savePreparation(
      f.repo,
      { ...content, title: "Revised" },
      prep,
      { status: "failed", branch: "main", commit: "", detail: "Unavailable" },
    );
    expect(briefs(f.repo)).toHaveLength(1);
    expect(healthyRuns(f.repo)).toHaveLength(1);
    expect(() =>
      launchPreparation(
        f.repo,
        prep.id,
        briefDigest(prep),
        options(),
        f.manifest.baseCommit,
      ),
    ).toThrow("revision changed");
    const launched = launchPreparation(
      f.repo,
      prep.id,
      briefDigest(revised),
      options(),
      f.manifest.baseCommit,
    );
    expect(new Set([prep.id, launched.id, launched.brief.id]).size).toBe(3);
    expect(launched.brief.content.title).toBe("Revised");
    expect(launched.brief.approval?.digest).toBe(briefDigest(launched.brief));
    expect(loadPreparation(f.repo, prep.id).approval).toBeUndefined();
    expect(() => savePreparation(f.repo, content, revised)).toThrow(
      "already launched",
    );
    expect(
      launchPreparation(
        f.repo,
        prep.id,
        briefDigest(revised),
        options(),
        f.manifest.baseCommit,
      ),
    ).toEqual(launched);
    expect(() =>
      launchPreparation(
        f.repo,
        prep.id,
        briefDigest(revised),
        { ...options(), concurrency: 1 },
        f.manifest.baseCommit,
      ),
    ).toThrow("approval changed");
  });
  it.each(["before-brief", "before-reservation", "before-manifest"])(
    "replays the exact committed launch after interruption %s",
    async (boundary) => {
      const f = await fixture();
      cleanups.push(f.bare.cleanup);
      const prep = savePreparation(f.repo, content);
      const expected = briefDigest(prep);
      const launched = launchPreparation(
        f.repo,
        prep.id,
        expected,
        options(),
        f.manifest.baseCommit,
      );
      const committed = fs.readFileSync(
        path.join(preparationDir(f.repo, prep.id), "launch.json"),
        "utf8",
      );
      // Simulate the durable prefix left by a crash at each publication boundary.
      fs.rmSync(launched.directory, { recursive: true });
      const directory = briefDir(f.repo, launched.brief.id);
      if (boundary === "before-brief")
        fs.rmSync(directory, { recursive: true });
      if (boundary === "before-reservation")
        fs.unlinkSync(path.join(directory, "reservation.json"));
      // A crash may also retain the transaction lock: committed data remains reconcilable.
      plantLock(`${preparationDir(f.repo, prep.id)}.lock`, {
        pid: await deadPid(),
      });
      expect(
        healthyRuns(f.repo)
          .map((m) => m.id)
          .sort(),
      ).toEqual([f.manifest.id, launched.id].sort());
      expect(loadManifest(f.repo, launched.id)).toEqual(launched);
      expect(
        launchPreparation(
          f.repo,
          prep.id,
          expected,
          options(),
          f.manifest.baseCommit,
        ),
      ).toEqual(launched);
      expect(briefs(f.repo)).toHaveLength(2);
      expect(
        fs.readFileSync(
          path.join(preparationDir(f.repo, prep.id), "launch.json"),
          "utf8",
        ),
      ).toBe(committed);
    },
  );
  it("refuses corruption instead of allocating replacement work", async () => {
    const f = await fixture();
    cleanups.push(f.bare.cleanup);
    const prep = savePreparation(f.repo, content);
    const launched = launchPreparation(
      f.repo,
      prep.id,
      briefDigest(prep),
      options(),
      f.manifest.baseCommit,
    );
    fs.writeFileSync(
      path.join(briefDir(f.repo, launched.brief.id), "brief.json"),
      JSON.stringify({ ...launched.brief, content }),
    );
    // Change a valid immutable value, not just its JSON syntax.
    const file = path.join(launched.directory, "manifest.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ ...launched, baseCommit: "a".repeat(40) }),
    );
    expect(() => preparationLaunch(f.repo, prep.id)).toThrow(
      "Immutable manifest changed",
    );
  });
});
