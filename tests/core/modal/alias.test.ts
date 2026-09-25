import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerSlashAlias } from "../../../src/core/modal/alias.ts";
import {
  commandByName,
  registerCommand,
} from "../../../src/core/modal/registry.ts";

const REGISTRY_KEY = Symbol.for("orca.pi/modal-registry");
const anchor = (name: string) => Symbol.for(`orca.pi/alias/${name}`);

/** A `pi` that records what the alias sends into the session. */
function fakePi() {
  const sendUserMessage = vi.fn();
  return {
    pi: { sendUserMessage } as unknown as ExtensionAPI,
    sendUserMessage,
  };
}

const ctx = {} as ExtensionContext;

/** The `:name` command as the registry holds it, or a throw. */
function alias(name: string) {
  const command = commandByName(name);
  if (command === undefined) throw new Error(`:${name} is not registered`);
  return command;
}

beforeEach(() => {
  const holder = globalThis as Record<symbol, unknown>;
  delete holder[REGISTRY_KEY];
  delete holder[anchor("pr")];
  delete holder[anchor("wt")];
});

describe("registerSlashAlias", () => {
  it("registers the : command once, under the given description", () => {
    const { pi } = fakePi();
    registerSlashAlias(pi, { name: "pr", description: "Pull requests" });
    expect(alias("pr").description).toBe("Pull requests");
    expect(() => registerCommand({ name: "pr", execute: () => {} })).toThrow(
      /already registered/,
    );
  });

  it("dispatches bare and with arguments to /name or an explicit target", () => {
    const pr = fakePi();
    const wt = fakePi();
    registerSlashAlias(pr.pi, { name: "pr", description: "Pull requests" });
    registerSlashAlias(wt.pi, {
      name: "wt",
      target: "worktree",
      description: "Worktrees",
    });
    for (const name of ["pr", "wt"]) {
      alias(name).execute("", ctx);
      alias(name).execute("  comments --all ", ctx);
    }
    expect(pr.sendUserMessage.mock.calls).toEqual([
      ["/pr", { expandPromptTemplates: true }],
      ["/pr comments --all", { expandPromptTemplates: true }],
    ]);
    expect(wt.sendUserMessage.mock.calls).toEqual([
      ["/worktree", { expandPromptTemplates: true }],
      ["/worktree comments --all", { expandPromptTemplates: true }],
    ]);
  });

  it("survives a second registration in the same process and dispatches through the newest pi", () => {
    const first = fakePi();
    registerSlashAlias(first.pi, { name: "pr", description: "Pull requests" });
    const second = fakePi();
    expect(() =>
      registerSlashAlias(second.pi, {
        name: "pr",
        description: "Pull requests",
      }),
    ).not.toThrow();
    const third = fakePi();
    registerSlashAlias(third.pi, { name: "pr", description: "Pull requests" });
    alias("pr").execute("web", ctx);
    expect(third.sendUserMessage).toHaveBeenCalledExactlyOnceWith("/pr web", {
      expandPromptTemplates: true,
    });
    expect(first.sendUserMessage).not.toHaveBeenCalled();
    expect(second.sendUserMessage).not.toHaveBeenCalled();
  });

  it("fails loudly when the alias runs with no dispatcher installed", () => {
    const { pi } = fakePi();
    registerSlashAlias(pi, { name: "pr", description: "Pull requests" });
    delete (globalThis as Record<symbol, unknown>)[anchor("pr")];
    expect(() => alias("pr").execute("", ctx)).toThrow(
      'alias ":pr" has no dispatcher',
    );
  });
});
