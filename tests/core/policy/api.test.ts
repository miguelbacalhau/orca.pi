import { describe, expect, it } from "vitest";
import {
  type PolicyTool,
  policyAllows,
  policyLists,
  type ToolPolicy,
} from "../../../src/core/policy/api.ts";

const builtin = (name: string): PolicyTool => ({
  name,
  parameters: {},
  sourceInfo: { path: `builtin:${name}`, source: "builtin" },
});
const extension = (name: string, parameters: unknown = {}): PolicyTool => ({
  name,
  parameters,
  sourceInfo: { path: "/somewhere/index.ts", source: "local" },
});
const schema = { type: "object" };
const policy: ToolPolicy = new Map([
  ["read", { tool: "builtin" }],
  ["ours", { tool: { parameters: schema } }],
  [
    "partly",
    {
      tool: { parameters: schema },
      accepts: (input: Record<string, unknown>) => input.write === undefined,
    },
  ],
]);

describe("a tool policy", () => {
  it("refuses what it does not list, and a tool pi does not know", () => {
    expect(policyAllows(policy, builtin("bash"), {})).toBe(false);
    expect(policyAllows(policy, extension("other"), {})).toBe(false);
    expect(policyAllows(policy, undefined, {})).toBe(false);
  });
  it("takes pi's own tool for a built-in rule, and no namesake", () => {
    expect(policyAllows(policy, builtin("read"), {})).toBe(true);
    expect(policyLists(policy, extension("read"))).toBe(false);
    // One of pi's built-in extensions, registering over the core tool.
    expect(
      policyLists(policy, {
        ...builtin("read"),
        sourceInfo: { path: "builtin:mcp", source: "builtin" },
      }),
    ).toBe(false);
  });
  it("tells an extension's tool by the schema it was registered with", () => {
    expect(policyAllows(policy, extension("ours", schema), {})).toBe(true);
    expect(policyLists(policy, extension("ours", { ...schema }))).toBe(false);
  });
  it("lists a tool it allows for some input only", () => {
    const tool = extension("partly", schema);
    expect(policyLists(policy, tool)).toBe(true);
    expect(policyAllows(policy, tool, { read: "x" })).toBe(true);
    expect(policyAllows(policy, tool, { write: {} })).toBe(false);
  });
});
