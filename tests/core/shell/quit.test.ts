import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { beginQuit, ownCommand } from "../../../src/core/execution/api.ts";

describe("a command Pi runs for the user with !", () => {
  // Pi's own way of starting one, which a quit has to know it by: on a Pi
  // upgrade this says whether it still does.
  it("is found and ended by a quit, as Pi starts it", async () => {
    // Longer than a test may take: only the quit ends it. Nobody cancels it.
    const command = "sleep 600 & wait";
    ownCommand(command, () => false);
    let started = () => {};
    const output = new Promise<void>((resolve) => {
      started = resolve;
    });
    // With something before it, as the setting for a command prefix puts.
    // Only for a quit that missed it: the test ends it then, and fails.
    const missed = new AbortController();
    const run = createLocalBashOperations().exec(
      `echo started\n${command}`,
      process.cwd(),
      { onData: () => started(), signal: missed.signal },
    );
    const ended = run.then(
      () => "ended",
      () => "ended",
    );
    try {
      await output;
      beginQuit();
      // Its death is under way by then: far sooner than anything else ends it.
      const how = await Promise.race([
        ended,
        new Promise<string>((resolve) => setTimeout(resolve, 5000, "missed")),
      ]);
      expect(how).toBe("ended");
    } finally {
      missed.abort();
      await ended;
    }
  });
});
