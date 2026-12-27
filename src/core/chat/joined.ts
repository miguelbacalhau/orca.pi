import {
  type Component,
  Container,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { drewIn, drewOf, setRowPad } from "../notice/api.ts";

/**
 * Pi's own chat, with the rows of the log that follow one another touching:
 * Pi puts an empty row before each thing it adds, and here the one between
 * two closed rows goes. A click on a row that Pi would not hear opens it.
 */

/** Says of a chat's drawing that it is of this module, whichever load of the extension put it there. */
const OURS = Symbol.for("orca.pi/joined-rows");

/** Pi's column of the chat, whose drawing and clicks are replaced on the one object that is it. */
interface Column extends Component {
  children: Component[];
}

const isColumn = (value: unknown): value is Column =>
  Array.isArray((value as Column | undefined)?.children) &&
  typeof (value as Column).render === "function" &&
  typeof (value as Column).invalidate === "function";

/**
 * The chat of Pi's screen as this module knows it: the last of the three
 * parts of the document (its header, what it loaded, the chat), which is the
 * first thing on the screen in both of Pi's modes. Undefined where it is laid
 * out otherwise.
 */
function chatOf(tui: TUI): Column | undefined {
  const document: unknown = (tui.children as Component[] | undefined)?.[0];
  if (!isColumn(document) || document.children.length !== 3) return undefined;
  if (!document.children.every(isColumn)) return undefined;
  const chat = document.children[2] as Column;
  const { render, handleMouse } = chat as {
    render: Column["render"] & { [OURS]?: true };
    handleMouse?: Column["handleMouse"] & { [OURS]?: true };
  };
  // A plain column, which draws its children one under the other: what draws
  // in another way, or was given another drawing or other clicks, keeps that.
  return Object.getPrototypeOf(chat) === Container.prototype &&
    (render[OURS] || render === Container.prototype.render) &&
    (handleMouse?.[OURS] || handleMouse === Container.prototype.handleMouse)
    ? chat
    : undefined;
}

/** What a frame drew: each child with its rows, and how many of them were left out at its start. */
interface Drawn {
  width: number;
  children: readonly Component[];
  parts: readonly (readonly string[])[];
  cuts: readonly number[];
  /** An empty row before all of them, where the first brings none: what is above is not the chat's. */
  top: number;
  lines: string[];
}

const same = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a === b || (a.length === b.length && a.every((one, at) => one === b[at]));

/** How many empty rows `rows` begins with. */
function blanks(rows: readonly string[]): number {
  let count = 0;
  while (count < rows.length && rows[count]?.trim() === "") count++;
  return count;
}

function draw(
  children: readonly Component[],
  width: number,
  previous: Drawn | undefined,
): Drawn {
  const parts = children.map((child) => {
    // Pi tells its setting to the component of an entry, and that to nobody.
    const { outputPad } = child as { outputPad?: unknown };
    if (typeof outputPad === "number") setRowPad(outputPad);
    return child.render(width);
  });
  const cuts = parts.map(() => 0);
  /** The row last drawn was one of the log, and what came since are empty rows of these. */
  let closed = false;
  let empty: number[] = [];
  children.forEach((child, index) => {
    const rows = parts[index] ?? [];
    if (rows.length === 0) return;
    const before = blanks(rows);
    if (before === rows.length) {
      empty.push(index);
      return;
    }
    const row = drewIn(child) === "closed";
    if (row && closed) {
      for (const at of empty) cuts[at] = parts[at]?.length ?? 0;
      cuts[index] = before;
    }
    closed = row;
    empty = [];
  });
  // What did not change stays the same array, by which Pi's screen knows it.
  if (
    previous?.width === width &&
    same(previous.children, children) &&
    same(previous.cuts, cuts) &&
    parts.every((rows, index) => same(rows, previous.parts[index] ?? []))
  )
    return previous;
  const first = parts.find((rows) => rows.length > 0);
  const top = first !== undefined && blanks(first) === 0 ? 1 : 0;
  const lines: string[] = top ? [""] : [];
  parts.forEach((rows, index) => {
    for (let at = cuts[index] ?? 0; at < rows.length; at++)
      lines.push(rows[at] as string);
  });
  return { width, children: [...children], parts, cuts, top, lines };
}

/** What Pi makes of a component's answer to the mouse, for whoever dispatches to it. */
function dispatch(
  component: Component,
  event: TuiMouseEvent,
): TuiMouseEventResult | undefined {
  const result = component.handleMouse?.(event);
  if (!result) return undefined;
  const takesKeys = typeof component.handleInput === "function";
  if ("target" in result)
    return (
      result.focus && takesKeys ? { ...result, focusTarget: component } : result
    ) as TuiMouseEventResult;
  if (!result.handled && !result.capture && !result.focus) return undefined;
  return {
    ...result,
    handled: true,
    ...(result.focus ? { focusTarget: component } : {}),
    target: {
      component,
      originX: event.screenX - event.x,
      originY: event.screenY - event.y,
      width: event.width,
      height: event.height,
    },
  } as TuiMouseEventResult;
}

/** Pi's components of what extensions write, which open as a whole and hear no click. */
type Folded = Component & {
  children?: readonly Component[];
  _expanded?: unknown;
  setExpanded?(expanded: boolean): void;
};

/** Opens or closes the row of ours that a click is on; false where it is no such row. */
function open(component: Folded): boolean {
  const { _expanded: opened, children = [] } = component;
  if (typeof opened !== "boolean" || !component.setExpanded) return false;
  if (!children.some((child) => drewOf(child) !== undefined)) return false;
  component.setExpanded(!opened);
  return true;
}

/**
 * Has the chat of `tui` draw its rows joined, and open the one that is
 * clicked. It is one object as long as Pi runs, so a later load of the
 * extension puts its own in the place of the one before. False where Pi's
 * screen is not laid out as this knows it: then nothing is changed.
 */
export function joinRows(tui: TUI): boolean {
  const chat = chatOf(tui);
  if (!chat) return false;
  let drawn: Drawn | undefined;
  /** What drew the last frame where `draw` could not. */
  let plain: Container | undefined;
  const render = (width: number): string[] => {
    try {
      drawn = draw(chat.children, width, drawn);
      return drawn.lines;
    } catch {
      // What fails for Pi too, fails there as it would without Orca.
      drawn = undefined;
      // On another one: Pi's keeps what it drew, which nothing here would replace.
      plain = new Container();
      plain.children = chat.children;
      return [...plain.render(width)];
    }
  };
  chat.render = Object.assign(render, { [OURS]: true });
  const handleMouse = (
    event: TuiMouseEvent,
  ): TuiMouseEventResult | undefined => {
    if (!drawn) return plain?.handleMouse(event);
    if (drawn.width !== event.width || event.y < drawn.top) return undefined;
    let { top } = drawn;
    for (const [index, child] of drawn.children.entries()) {
      const rows = drawn.parts[index]?.length ?? 0;
      const cut = drawn.cuts[index] ?? 0;
      const below = top + rows - cut;
      if (event.y < below) {
        const y = event.y - top + cut;
        const result = dispatch(child, { ...event, y, height: rows });
        if (result || event.type !== "click" || event.button !== "left")
          return result;
        // Not on the empty row before it.
        return y >= blanks(drawn.parts[index] ?? []) && open(child)
          ? { handled: true }
          : undefined;
      }
      top = below;
    }
    return undefined;
  };
  chat.handleMouse = Object.assign(handleMouse, { [OURS]: true });
  return true;
}
