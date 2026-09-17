import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { runExecutionDemo } from "../../../demo/execution-demo/scenario.ts";

it("reuses completed work, reconciles publication and isolates rejected verification", async () => {
  expect(await runExecutionDemo({} as ExtensionAPI)).toEqual({
    reusedSteps: 2,
    verificationRuns: 1,
    reconciledPublication: true,
    rejectedTargetUnchanged: true,
  });
}, 15000);
