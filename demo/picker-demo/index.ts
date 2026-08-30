import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { type PickItem, pick } from "../../extensions/picker/api.ts";

const FRUITS: PickItem[] = [
  { value: "apple", label: "Apple", description: "crisp and sweet" },
  { value: "banana", label: "Banana", description: "yellow and soft" },
  { value: "cherry", label: "Cherry", description: "small and tart" },
  { value: "date", label: "Date", description: "dense and sugary" },
  { value: "elderberry", label: "Elderberry" },
];

const LOAD_DELAY_MS = 1500;

const FAILING_SOURCE_MESSAGE = "demo source failed on purpose";

/** An async source slow enough that the loading state is visible. */
function delayedFruits(): Promise<PickItem[]> {
  return new Promise((resolve) => {
    setTimeout(() => resolve(FRUITS), LOAD_DELAY_MS);
  });
}

/**
 * Renders a `pick()` result for echoing back to the user. An empty array
 * (multi mode confirmed with nothing toggled) reads differently from
 * `undefined` (cancelled) on purpose — the two are distinct outcomes.
 */
function describeResult(result: PickItem | PickItem[] | undefined): string {
  if (result === undefined) {
    return "nothing was picked";
  }
  if (Array.isArray(result)) {
    return result.length === 0
      ? "empty selection (confirmed with nothing toggled)"
      : `picked ${result.length}: ${result.map((item) => item.label).join(", ")}`;
  }
  return `picked: ${result.label} (${result.value})`;
}

interface DemoReporter {
  /** Shows the transcript so far plus what the user should do next. */
  step(instruction: string): void;
  /** Appends a result line that stays visible for the rest of the walk. */
  result(line: string): void;
}

/**
 * Reports scenario progress through `ctx.ui.notify`.
 *
 * A notification replaces the previous one while it is still the last thing in
 * the chat, so a plain per-scenario `notify` would erase each result as soon as
 * the next scenario announced itself. Every message therefore re-sends the
 * whole transcript, which the TUI updates in place into one growing block.
 */
function createReporter(ctx: ExtensionCommandContext): DemoReporter {
  const results: string[] = [];
  const show = (instruction?: string): void => {
    const lines =
      instruction === undefined ? results : [...results, instruction];
    ctx.ui.notify(lines.join("\n"), "info");
  };
  return {
    step: (instruction) => {
      show(instruction);
    },
    result: (line) => {
      results.push(line);
      show();
    },
  };
}

export default function pickerDemoExtension(pi: ExtensionAPI): void {
  pi.registerCommand("picker-demo", {
    description:
      "Walk the picker API: single, multi, async loading, cancellation, failing source",
    handler: async (
      _args: string,
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const report = createReporter(ctx);

      // 1 — single pick over a rich list.
      report.step("Scenario 1/5 — single pick: type to filter, enter selects");
      const single = await pick(ctx, {
        title: "Pick a fruit",
        options: FRUITS,
      });
      report.result(`Scenario 1 result: ${describeResult(single)}`);

      // 2 — multi-select; an empty confirmed set is a valid result.
      report.step(
        "Scenario 2/5 — multi-select: tab toggles, enter confirms (empty set is valid)",
      );
      const multi = await pick(ctx, {
        title: "Pick some fruits",
        options: FRUITS,
        multi: true,
      });
      report.result(`Scenario 2 result: ${describeResult(multi)}`);

      // 3 — async source with a visible loading state.
      report.step(
        "Scenario 3/5 — async source: expect a loading state (~1.5s), then pick",
      );
      const fromAsync = await pick(ctx, {
        title: "Pick a fruit (async source)",
        options: delayedFruits,
      });
      report.result(`Scenario 3 result: ${describeResult(fromAsync)}`);

      // 4 — cancellation, once from the rendered list and once while loading.
      report.step("Scenario 4a/5 — press ESC on this list");
      const cancelledFromList = await pick(ctx, {
        title: "Press ESC now",
        options: FRUITS,
      });
      report.result(`Scenario 4a result: ${describeResult(cancelledFromList)}`);

      report.step(
        "Scenario 4b/5 — press ESC while this one is still loading (~1.5s window)",
      );
      const cancelledFromLoading = await pick(ctx, {
        title: "Press ESC during loading",
        options: delayedFruits,
      });
      report.result(
        `Scenario 4b result: ${describeResult(cancelledFromLoading)}`,
      );

      // 5 — failing source: the picker dismisses and pick() rejects.
      report.step(
        "Scenario 5/5 — failing source: picker should dismiss and report the error",
      );
      try {
        await pick(ctx, {
          title: "This source fails",
          options: () => Promise.reject(new Error(FAILING_SOURCE_MESSAGE)),
        });
        report.result(
          "Scenario 5 UNEXPECTED: pick() resolved instead of rejecting",
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        report.result(
          `Scenario 5 result: source failed as expected — ${message}`,
        );
      }

      report.step("/picker-demo finished all five scenarios");
    },
  });
}
