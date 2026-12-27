import {
  initTheme,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { lostResult, type Renderers } from "../../../src/core/shell/api.ts";
import { plain } from "../conversation/fixture.ts";

/** A tool's call in Pi's component; without a `result` it still runs. */
export function madeCall(
  renderers: Renderers,
  result?: { text?: string; details?: object; isError?: boolean } | "lost",
  { args = {}, expanded = false } = {},
): ToolExecutionComponent {
  initTheme("dark");
  const component = new ToolExecutionComponent(
    "x",
    "c1",
    args,
    {},
    renderers as never,
    { requestRender: () => {} } as never,
    "/r",
  );
  component.setExpanded(expanded);
  if (result === "lost")
    component.updateResult(
      lostResult(undefined, { type: "text", text: "[interrupted]" }) as never,
    );
  else if (result)
    component.updateResult({
      content: [{ type: "text", text: result.text ?? "For the model" }],
      details: result.details,
      isError: result.isError === true,
    } as never);
  return component;
}

/** Its rows. */
export const drawnCall = (...call: Parameters<typeof madeCall>): string[] =>
  plain(madeCall(...call).render(120)).map((row) => row.trimEnd());
