import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createWriteToolDefinition,
  type ExtensionAPI,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import type { Renderers } from "../../../src/core/shell/api.ts";
import { plain } from "../conversation/fixture.ts";

type Args = Record<string, unknown>;
type Handler = (event: object, ctx: object) => void;

interface Made {
  name: string;
  args: Args;
  /** Whether it failed; undefined for a call that has no result. */
  error?: boolean;
}

const click = (y: number) =>
  ({
    ...{ type: "click", button: "left", x: 12, y, width: 80, height: 99 },
  }) as never;

/**
 * Pi's own chat as `/resume` makes it, of replies each with its calls, with
 * the rows that `wire` registers. `others` draw a tool as another extension
 * does, which was loaded `first` where it does not ask Orca, or asks and
 * draws the tool all the same. A function makes them of Orca's, for one that
 * draws some calls alone.
 */
export function resumed(
  wire: (pi: ExtensionAPI) => void,
  replies: readonly (readonly Made[])[],
  others: Record<string, object | ((orcas: Renderers) => object)> = {},
  first: "after" | "unasked" | "asked" = "after",
) {
  const handlers: [string, Handler][] = [];
  const renderers: ((name: string, next: () => unknown) => unknown)[] = [];
  wire({
    on: (type: string, handler: Handler) => handlers.push([type, handler]),
    registerToolRenderer: (one: (typeof renderers)[number]) =>
      renderers.push(one),
  } as never);
  const entries: { id: string }[] = [];
  const save = (message: object) =>
    entries.push({
      type: "message",
      id: `e${entries.length}`,
      parentId: entries.at(-1)?.id ?? null,
      message,
    } as never);
  const own: Record<string, object> = {
    write: createWriteToolDefinition("/r"),
    edit: createEditToolDefinition("/r"),
    bash: createBashToolDefinition("/r"),
    find: createFindToolDefinition("/r"),
  };
  const asked = (name: string, base: unknown): Renderers =>
    renderers.reduce<() => unknown>(
      (next, one) => () => one(name, next),
      () => base,
    )() as Renderers;
  const drawing = (name: string) => {
    const other = others[name];
    if (typeof other === "function") return other(asked(name, own[name]));
    if (first === "unasked" && other) return other;
    if (first === "asked") return { ...asked(name, own[name]), ...other };
    return asked(name, other ?? own[name]);
  };
  const rows: ToolExecutionComponent[] = [];
  const ids: string[] = [];
  /** Saves a reply; what is returned makes its rows, as Pi does once all is read. */
  const saved = (calls: readonly Made[]) => {
    const its = calls.map((_, at) => `c${entries.length}-${at}`);
    save({ role: "user", content: "Go" });
    save({
      role: "assistant",
      stopReason: "toolUse",
      content: calls.map(({ name, args }, at) => ({
        type: "toolCall",
        id: its[at],
        name,
        arguments: args,
      })),
    });
    for (const [at, { error }] of calls.entries())
      if (error !== undefined)
        save({
          role: "toolResult",
          toolCallId: its[at],
          isError: error,
          content: [],
        });
    return () => {
      for (const [at, { name, args, error }] of calls.entries()) {
        const id = its[at] as string;
        const component = new ToolExecutionComponent(
          name,
          id,
          args,
          {},
          drawing(name) as never,
          { requestRender: () => {} } as never,
          "/r",
        );
        if (error !== undefined)
          component.updateResult({
            content: [
              { type: "text", text: error ? "Permission denied" : "ok" },
            ],
            isError: error,
          });
        rows.push(component);
        ids.push(id);
      }
    };
  };
  const made = replies.map(saved);
  const sessionManager = {
    getLeafId: () => entries.at(-1)?.id,
    buildContextEntries: () => entries,
    getEntry: (id: string) => entries.find((entry) => entry.id === id),
  };
  for (const [type, handler] of handlers)
    if (type === "session_start") handler({}, { sessionManager });
  for (const draw of made) draw();
  return {
    rows,
    /** The id of the last call. */
    last: () => ids.at(-1) ?? "",
    /** What Pi tells of its own work. */
    tell: (type: string, event: object = {}) => {
      for (const [heard, handler] of handlers)
        if (heard === type) handler(event, { sessionManager });
    },
    /** The user's next message, saved. */
    ask: () => save({ role: "user", content: "And now?" }),
    /** One more reply, saved whole. */
    reply: (calls: readonly Made[]) => saved(calls)(),
    click: (at: number) => {
      rows[at]?.render(80);
      return rows[at]?.handleMouse(click(1));
    },
    screen: (width = 80) =>
      rows.flatMap((row) =>
        plain(row.render(width)).map((line) => line.trimEnd()),
      ),
  };
}
