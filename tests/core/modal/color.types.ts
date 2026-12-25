import type { ModeDefinition } from "../../../src/core/modal/types.ts";

// Checked by tsc. Widening color to string makes both directives fail.
type Color = ModeDefinition["color"];
export const accent: Color = "accent";
// @ts-expect-error a literal ANSI code is not a semantic color
export const ansi: Color = "\x1b[34m";
// @ts-expect-error an unknown name has no theme entry
export const unknownName: Color = "blue";
