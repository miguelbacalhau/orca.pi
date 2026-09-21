import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import {
  getSetting,
  openMenu,
  setSetting,
  storedSetting,
} from "../../../src/core/menu/api.ts";
import type { MenuOutcome } from "../../../src/core/menu/component.ts";
import { settingsFilePath } from "../../../src/core/menu/store.ts";
import type { MenuDefinition } from "../../../src/core/menu/types.ts";

const ESC = "\u001b";
const CR = "\r";
const DOWN = `${ESC}[B`;
const RIGHT = `${ESC}[C`;

const theme = {
  fg: (_c: string, t: string) => t,
  bold: (t: string) => t,
} as unknown as Theme;
const tui = { requestRender: () => {} } as unknown as TUI;

type Component = {
  render: (width: number) => string[];
  handleInput?: (data: string) => void;
  dispose?: () => void;
};
type Factory = (
  tui: TUI,
  theme: Theme,
  keybindings: unknown,
  done: (outcome: MenuOutcome) => void,
) => Component;

const def: MenuDefinition = {
  title: "Demo settings",
  file: "prefs",
  properties: [
    {
      key: "color",
      label: "Color",
      options: [
        { value: "red", label: "Red" },
        { value: "green", label: "Green" },
        { value: "blue", label: "Blue" },
      ],
      default: "red",
    },
    {
      key: "sound",
      label: "Sound",
      options: [
        { value: "on", label: "On" },
        { value: "off", label: "Off" },
      ],
      default: "on",
    },
  ],
};

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "menu-api-"));
  tempDirs.push(dir);
  return dir;
}

/** Writes `contents` at the definition's settings file inside `cwd`. */
function seedSettings(cwd: string, contents: string): string {
  const file = settingsFilePath(cwd, def.file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, "utf8");
  return file;
}

/** The settings file's parsed contents; `undefined` when it does not exist. */
function storedSettings(cwd: string): Record<string, string> | undefined {
  const file = settingsFilePath(cwd, def.file);
  if (!fs.existsSync(file)) {
    return undefined;
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/**
 * Whether chmod can actually deny this process a write — false for root and on
 * platforms without POSIX permissions, where the failing-write test cannot be
 * set up. Mirrors `probeReadDenial` in store.test.ts.
 */
function probeWriteDenial(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "menu-api-probe-"));
  try {
    fs.chmodSync(dir, 0o500);
    try {
      fs.writeFileSync(path.join(dir, "probe"), "probe", "utf8");
      return false;
    } catch {
      return true;
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const writesCanBeDenied = probeWriteDenial();

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A ctx that needs no TUI: enough for `getSetting`/`setSetting`. */
function plainCtx(cwd: string): ExtensionContext {
  return { mode: "print", cwd } as unknown as ExtensionContext;
}

/** A TUI ctx whose `custom` builds the real component and exposes it. */
function tuiCtx(cwd: string): {
  ctx: ExtensionContext;
  component: () => Component;
} {
  let component: Component | undefined;
  const ctx = {
    mode: "tui",
    cwd,
    ui: {
      custom: (factory: Factory) =>
        new Promise((resolve) => {
          component = factory(
            tui,
            theme,
            {},
            resolve as (outcome: MenuOutcome) => void,
          );
        }),
    },
  } as unknown as ExtensionContext;
  return { ctx, component: () => component as Component };
}

/**
 * Opens the menu and waits a tick so the component exists. `openMenu` builds
 * it synchronously with the fake `custom`, but the wait matches the picker's
 * api test and keeps the helper robust.
 */
async function open(
  cwd: string,
  definition: MenuDefinition = def,
): Promise<{
  result: Promise<void>;
  component: Component;
  view: () => string;
}> {
  const { ctx, component } = tuiCtx(cwd);
  const result = openMenu(ctx, definition);
  await new Promise((r) => setTimeout(r, 0));
  return {
    result,
    component: component(),
    view: () => component().render(80).join("\n"),
  };
}

describe("openMenu mode guard", () => {
  it.each(["print", "rpc", "json"] as const)(
    "rejects outside TUI mode naming the actual mode (%s)",
    async (mode) => {
      let customCalls = 0;
      const ctx = {
        mode,
        cwd: makeTempDir(),
        ui: {
          custom: () => {
            customCalls += 1;
            return Promise.resolve({ kind: "closed" });
          },
        },
      } as unknown as ExtensionContext;

      await expect(openMenu(ctx, def)).rejects.toThrow(mode);
      expect(customCalls).toBe(0);
    },
  );

  it("reports the mode, not the definition, when both are wrong", async () => {
    const ctx = {
      mode: "print",
      cwd: makeTempDir(),
      ui: {
        custom: () => Promise.resolve({ kind: "closed" }),
      },
    } as unknown as ExtensionContext;
    const broken: MenuDefinition = {
      ...def,
      properties: [{ ...def.properties[0], default: "mauve" }],
    };

    await expect(openMenu(ctx, broken)).rejects.toThrow(
      /requires TUI mode.*"print"/,
    );
  });

  it("rejects an incoherent definition before opening the menu", async () => {
    const { ctx, component } = tuiCtx(makeTempDir());
    const broken: MenuDefinition = {
      ...def,
      properties: [{ ...def.properties[0], default: "mauve" }],
    };

    await expect(openMenu(ctx, broken)).rejects.toThrow(/default "mauve"/);
    expect(component()).toBeUndefined();
  });
});

describe("openMenu initial values", () => {
  it("shows the declared defaults when no settings file exists", async () => {
    const cwd = makeTempDir();
    const { result, component, view } = await open(cwd);

    expect(view()).toContain("Color: red");
    expect(view()).toContain("Sound: on");

    component.handleInput?.(ESC);
    await expect(result).resolves.toBeUndefined();
  });

  it("substitutes the default for a stored value that is no longer declared", async () => {
    const cwd = makeTempDir();
    seedSettings(cwd, '{"color":"chartreuse","keep":"me"}');
    const { result, component, view } = await open(cwd);

    // The component renders what it is handed verbatim, so seeing "red" here
    // proves api.ts passed an effectiveValues map rather than the raw record.
    expect(view()).toContain("Color: red");
    expect(view()).not.toContain("chartreuse");

    component.handleInput?.(ESC);
    await result;
  });
});

describe("openMenu save-per-change", () => {
  it("persists a cycle at change time, preserving undeclared keys", async () => {
    const cwd = makeTempDir();
    seedSettings(cwd, '{"keep":"me"}');
    const { result, component, view } = await open(cwd);

    component.handleInput?.(RIGHT);

    // Read from disk while the menu is still open: the write happens at
    // change time, not on exit.
    expect(storedSettings(cwd)).toEqual({ keep: "me", color: "green" });
    expect(view()).toContain("Color: green");

    component.handleInput?.(ESC);
    await expect(result).resolves.toBeUndefined();
    expect(storedSettings(cwd)).toEqual({ keep: "me", color: "green" });
  });

  it("persists a drill-in choice at change time", async () => {
    const cwd = makeTempDir();
    const { result, component } = await open(cwd);

    component.handleInput?.(DOWN);
    component.handleInput?.(CR);
    component.handleInput?.(DOWN);
    component.handleInput?.(CR);

    expect(storedSettings(cwd)).toEqual({ sound: "off" });

    component.handleInput?.(ESC);
    await result;
  });

  it("writes nothing when the menu is closed without a change", async () => {
    const cwd = makeTempDir();
    const { result, component } = await open(cwd);

    component.handleInput?.(ESC);
    await expect(result).resolves.toBeUndefined();
    expect(fs.existsSync(settingsFilePath(cwd, def.file))).toBe(false);
  });
});

describe("custom directory", () => {
  /** `def` anchored at `<tmp>/shared/configs`, away from any cwd. */
  function sharedDef(tmp: string): { def: MenuDefinition; file: string } {
    const directory = path.join(tmp, "shared", "configs");
    return {
      def: { ...def, directory },
      file: path.join(directory, `${def.file}.json`),
    };
  }

  it("reads and writes there from the menu, creating it on first write", async () => {
    const tmp = makeTempDir();
    const cwd = path.join(tmp, "worktree-a");
    fs.mkdirSync(cwd);
    const shared = sharedDef(tmp);
    const { result, component, view } = await open(cwd, shared.def);

    component.handleInput?.(RIGHT);

    expect(view()).toContain("Color: green");
    expect(JSON.parse(fs.readFileSync(shared.file, "utf8"))).toEqual({
      color: "green",
    });
    expect(fs.existsSync(path.join(cwd, ".pi"))).toBe(false);

    component.handleInput?.(ESC);
    await expect(result).resolves.toBeUndefined();
  });

  it("is the same file whatever the cwd, for getSetting and setSetting", () => {
    const tmp = makeTempDir();
    const shared = sharedDef(tmp);
    const a = plainCtx(path.join(tmp, "worktree-a"));
    const b = plainCtx(path.join(tmp, "worktree-b"));

    setSetting(a, shared.def, "sound", "off");

    expect(getSetting(b, shared.def, "sound")).toBe("off");
    expect(storedSetting(b, shared.def, "sound")).toBe("off");
    expect(fs.existsSync(path.join(tmp, "worktree-a"))).toBe(false);
    expect(fs.existsSync(path.join(tmp, "worktree-b"))).toBe(false);
  });

  it("keeps the .pi/settings path for a definition without one", () => {
    const cwd = makeTempDir();

    setSetting(plainCtx(cwd), def, "sound", "off");

    expect(storedSettings(cwd)).toEqual({ sound: "off" });
  });
});

describe("storedSetting", () => {
  it("returns undefined with no settings file and for an unset key", () => {
    const cwd = makeTempDir();

    expect(storedSetting(plainCtx(cwd), def, "color")).toBeUndefined();

    seedSettings(cwd, '{"sound":"off"}');

    expect(storedSetting(plainCtx(cwd), def, "color")).toBeUndefined();
    expect(storedSetting(plainCtx(cwd), def, "sound")).toBe("off");
  });

  it("returns a stored value that is no longer a declared option", () => {
    const cwd = makeTempDir();
    seedSettings(cwd, '{"color":"chartreuse"}');

    // The pair is what lets a caller tell a stale value from a real default.
    expect(storedSetting(plainCtx(cwd), def, "color")).toBe("chartreuse");
    expect(getSetting(plainCtx(cwd), def, "color")).toBe("red");
  });

  it("throws on an undeclared key", () => {
    expect(() => storedSetting(plainCtx(makeTempDir()), def, "nope")).toThrow(
      /unknown setting key/,
    );
  });
});

describe("openMenu write failure", () => {
  it.skipIf(!writesCanBeDenied)(
    "rejects with the fs error and keeps the pre-change value on disk",
    async () => {
      const cwd = makeTempDir();
      const file = seedSettings(cwd, '{"color":"blue"}');
      const settingsDir = path.dirname(file);
      const { result, component, view } = await open(cwd);

      try {
        // Read-only directory: `writeSetting`'s sibling temp file cannot be
        // created, while the seeded file stays readable.
        fs.chmodSync(settingsDir, 0o500);
        component.handleInput?.(RIGHT);
        await expect(result).rejects.toMatchObject({
          code: expect.stringMatching(/EACCES|EPERM/),
        });
        // The display never got ahead of the file.
        expect(view()).toContain("Color: blue");
      } finally {
        fs.chmodSync(settingsDir, 0o700);
      }

      expect(storedSettings(cwd)).toEqual({ color: "blue" });
    },
  );

  it("rejects with the fs error when the settings directory cannot be created", async () => {
    const cwd = makeTempDir();
    // A plain file where `.pi/` must be a directory: mkdirSync fails ENOTDIR.
    fs.writeFileSync(path.join(cwd, ".pi"), "not a dir", "utf8");
    const { result, component, view } = await open(cwd);

    component.handleInput?.(RIGHT);

    await expect(result).rejects.toMatchObject({ code: "ENOTDIR" });
    expect(view()).toContain("Color: red");
  });
});

describe("getSetting", () => {
  it("returns the declared default with no settings file, without a TUI", () => {
    const cwd = makeTempDir();

    expect(getSetting(plainCtx(cwd), def, "color")).toBe("red");
    expect(getSetting(plainCtx(cwd), def, "sound")).toBe("on");
  });

  it("returns the default for a stored value that is no longer declared", () => {
    const cwd = makeTempDir();
    seedSettings(cwd, '{"color":"chartreuse"}');

    expect(getSetting(plainCtx(cwd), def, "color")).toBe("red");
  });

  it("reads the file fresh on every call rather than caching", () => {
    const cwd = makeTempDir();
    const ctx = plainCtx(cwd);
    expect(getSetting(ctx, def, "color")).toBe("red");

    seedSettings(cwd, '{"color":"blue"}');

    expect(getSetting(ctx, def, "color")).toBe("blue");
  });

  it("throws on an undeclared key", () => {
    expect(() => getSetting(plainCtx(makeTempDir()), def, "nope")).toThrow(
      /unknown setting key/,
    );
  });
});

describe("setSetting", () => {
  it("is visible to an immediate fresh read and lands in the file", () => {
    const cwd = makeTempDir();
    const ctx = plainCtx(cwd);

    setSetting(ctx, def, "color", "blue");

    expect(getSetting(ctx, def, "color")).toBe("blue");
    expect(storedSettings(cwd)).toEqual({ color: "blue" });
  });

  it("preserves keys the definition does not declare", () => {
    const cwd = makeTempDir();
    seedSettings(cwd, '{"keep":"me"}');

    setSetting(plainCtx(cwd), def, "sound", "off");

    expect(storedSettings(cwd)).toEqual({ keep: "me", sound: "off" });
  });

  it("throws on an undeclared key", () => {
    const cwd = makeTempDir();

    expect(() => setSetting(plainCtx(cwd), def, "nope", "red")).toThrow(
      /unknown setting key/,
    );
    expect(storedSettings(cwd)).toBeUndefined();
  });

  it("throws on a value that is not a declared option", () => {
    const cwd = makeTempDir();

    expect(() => setSetting(plainCtx(cwd), def, "color", "mauve")).toThrow(
      /not a declared option/,
    );
    expect(storedSettings(cwd)).toBeUndefined();
  });

  it("propagates an fs failure instead of swallowing it", () => {
    const cwd = makeTempDir();
    fs.writeFileSync(path.join(cwd, ".pi"), "not a dir", "utf8");

    expect(() => setSetting(plainCtx(cwd), def, "color", "blue")).toThrow(
      /ENOTDIR/,
    );
  });
});

describe("external properties", () => {
  const external = (writes: string[]): MenuDefinition => ({
    ...def,
    properties: [
      def.properties[0],
      {
        ...def.properties[1],
        external: {
          value: "off",
          write: async (value) => {
            writes.push(value);
          },
        },
      },
    ],
  });

  it("shows the caller's value and hands a change to its write, not the file", async () => {
    const cwd = makeTempDir();
    const writes: string[] = [];
    const { result, component, view } = await open(cwd, external(writes));
    expect(view()).toContain("Sound: off");

    component.handleInput?.(DOWN);
    component.handleInput?.(RIGHT);
    await new Promise((r) => setTimeout(r, 0));
    expect(writes).toEqual(["on"]);
    expect(view()).toContain("Sound: on");
    expect(storedSettings(cwd)).toBeUndefined();

    component.handleInput?.(ESC);
    await expect(result).resolves.toBeUndefined();
  });

  it("is refused by getSetting, storedSetting, and setSetting", () => {
    const ctx = plainCtx(makeTempDir());
    const definition = external([]);
    const refusal = 'setting "sound" is external';
    expect(() => getSetting(ctx, definition, "sound")).toThrow(refusal);
    expect(() => storedSetting(ctx, definition, "sound")).toThrow(refusal);
    expect(() => setSetting(ctx, definition, "sound", "on")).toThrow(refusal);
  });
});
