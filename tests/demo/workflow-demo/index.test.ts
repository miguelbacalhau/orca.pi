import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { review, scope } from "../../../demo/workflow-demo/contracts.ts";
import workflowDemoExtension, {
  reviewWorkflow,
} from "../../../demo/workflow-demo/index.ts";
import reviewImpl from "../../../demo/workflow-demo/phases/review.ts";
import scopeImpl from "../../../demo/workflow-demo/phases/scope.ts";

// Registration and shape only: the run handler is never invoked here, because
// calling it would run git and spawn real `pi` children during the test run.
describe("workflow-demo extension entry", () => {
  it("registers exactly the two demo commands, each with a handler", () => {
    const registered: Array<{ name: string; handler: unknown }> = [];
    const pi = {
      registerCommand: (name: string, options: { handler: unknown }) => {
        registered.push({ name, handler: options.handler });
      },
    } as unknown as ExtensionAPI;

    workflowDemoExtension(pi);

    expect(registered.map((command) => command.name)).toEqual([
      "workflow-demo",
      "workflow-demo-hide",
    ]);
    for (const command of registered) {
      expect(typeof command.handler).toBe("function");
    }
  });

  it("declares the phases its implementations fulfil, in order", () => {
    // Importing the phase files is itself the compile-time check that each
    // implements the contract it imports; this pins the runtime pairing.
    expect(scopeImpl.contract).toBe(scope);
    expect(reviewImpl.contract).toBe(review);
    expect(reviewWorkflow.phases).toEqual([scope, review]);
    expect(reviewWorkflow.result).toBe(review.output);
  });
});
