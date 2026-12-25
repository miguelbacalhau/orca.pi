import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { arrive } from "./api.ts";

/**
 * Every message is noted as it reaches Pi, first of all: whoever rewrites it,
 * as `core/mentions` does, takes its time, in which another question may come,
 * and leaves another text. Nothing is ever taken from Pi here.
 */
export default function answersExtension(pi: ExtensionAPI): void {
  pi.on("input", ({ source, text }) => {
    arrive(text, source);
  });
}
