import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";

const KEY = Symbol.for("@earendil-works/pi-coding-agent:theme");

/** What Pi hands to extensions: one object, which draws with the theme there is by then. */
const current = new Proxy({} as Theme, {
  get: (_target, key) => {
    const theme = (globalThis as unknown as Record<symbol, Theme>)[KEY];
    return Reflect.get(theme as Theme, key);
  },
});

/** Pi's own `dark` or `light` theme, which Pi and whoever has this object draw with from here on. */
export function realTheme(name: "dark" | "light"): Theme {
  initTheme(name);
  return current;
}
