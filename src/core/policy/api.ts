/**
 * Default-deny tool policies: which registered tools a session may call, and
 * with what input. A policy lists what it allows; a tool it does not list, or
 * lists but finds replaced by another of the same name, is refused.
 *
 * Pure: the caller hands in the policy and what pi reports about its tools,
 * and enforces the answer itself (a `tool_call` handler sees every call, the
 * nested ones a tool makes through `ctx.executeTool` included).
 */

/** What a policy reads of a registered tool: pi's `ToolInfo` has it. */
export interface PolicyTool {
  name: string;
  parameters: unknown;
  sourceInfo: { path: string; source: string };
}

/** One allowed tool. */
export interface ToolRule {
  /**
   * Which tool of that name is meant: pi's own (`builtin`), or the one
   * registered with exactly this parameter schema object. A name alone
   * proves nothing, because an extension may register a tool over a
   * built-in, or before another extension's.
   */
  tool: "builtin" | { parameters: unknown };
  /** Which input is allowed; every input when omitted. */
  accepts?(input: Record<string, unknown>): boolean;
}

/** The allowed tools, by name. */
export type ToolPolicy = ReadonlyMap<string, ToolRule>;

/** Whether `tool` is one the policy lists, and not a namesake. */
export function policyLists(policy: ToolPolicy, tool: PolicyTool): boolean {
  const rule = policy.get(tool.name);
  if (rule === undefined) return false;
  if (rule.tool === "builtin")
    // Pi's built-in extensions are `builtin` too, under their own path.
    return (
      tool.sourceInfo.source === "builtin" &&
      tool.sourceInfo.path === `builtin:${tool.name}`
    );
  return tool.parameters === rule.tool.parameters;
}

/** Whether the policy allows calling `tool`, undefined when unknown, with `input`. */
export function policyAllows(
  policy: ToolPolicy,
  tool: PolicyTool | undefined,
  input: Record<string, unknown>,
): boolean {
  return (
    tool !== undefined &&
    policyLists(policy, tool) &&
    policy.get(tool.name)?.accepts?.(input) !== false
  );
}
