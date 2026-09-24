import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  type DefinedCommand,
  defineCommand,
  noArgs,
  UsageError,
} from "../../core/command/api.ts";
import { openMenu, setSetting } from "../../core/menu/api.ts";
import { pick } from "../../core/picker/api.ts";
import {
  clearDefaultWorktree,
  refreshWorktrees,
  setDefaultWorktree,
  switchToWorktree,
} from "../../core/worktree/api.ts";
import { approveDocument } from "./approval.ts";
import {
  configDefinition,
  defaultKeys,
  INHERIT,
  renderModels,
  resolveModels,
  SESSION,
  stageKeys,
  thinkingLevels,
  toolRows,
} from "./config.ts";
import { stages } from "./contracts.ts";
import type { OrcaController } from "./controller.ts";
import { handoffToken } from "./launch-handoff.ts";
import { pendingResolutions } from "./resolution.ts";
import {
  activeRun,
  runChoices,
  runSelectionMessage,
  selectPreparation,
  selectRun,
} from "./session.ts";
import {
  archived,
  archiveRun,
  loadManifest,
  manifests,
  type Repository,
  savePreparation,
  view,
} from "./store.ts";
import { runWorktree } from "./worktree.ts";

/** What the verbs need from the wiring function's locals. */
export interface OrcaCommandDeps {
  pi: ExtensionAPI;
  controller: Pick<OrcaController, "start">;
  getRepo(ctx: ExtensionContext): Promise<Repository>;
  /** Republish run progress for `repo`. */
  refresh(repo: Repository): void;
  /** The `orca:context` message for `request`, to send into a session. */
  contextMessage(
    ctx: ExtensionContext,
    repo: Repository,
    request: string,
    summary?: string,
  ): Parameters<ExtensionAPI["sendMessage"]>[0];
  /** Send the context message into this session, as a follow-up. */
  loadContext(
    ctx: ExtensionContext,
    repo: Repository,
    request: string,
    triggerTurn: boolean,
    summary?: string,
  ): void;
  /** Open the chat discussion of the active run's pending blocker. */
  discussResolution(ctx: ExtensionContext, repo: Repository): void;
  /** Continue a launch approval that crossed a worktree switch. */
  enterLaunchedRun(token: string, ctx: ExtensionCommandContext): Promise<void>;
  /** Diagnose worktree provisioning and offer the doctor's deep pass. */
  doctor(ctx: ExtensionCommandContext, mode: "init" | "doctor"): Promise<void>;
  /**
   * The models the current session can pin, as `provider/id`, for argument
   * completion, which gets no context of its own. Empty before a session
   * starts.
   */
  availableModels(): string[];
}

export const NO_ACTIVE_RUN = "No active run. Select one with /orca list.";

/** One line per fact the `orca_run` tool's `status` action summarizes. */
export function runSummary(run: ReturnType<typeof view>): string {
  const outcome = run.outcome as { status?: string } | undefined;
  const statuses: Record<string, string> = {
    finished: `Orca ${outcome?.status ?? "finished"}`,
    "awaiting-resolution": "Orca needs your input",
    "running-recently-observed": "Orca running",
    "owned-or-uncertain": "Orca ownership needs checking",
    interrupted: "Orca interrupted",
  };
  const cancellation: Record<string, string> = {
    requested: "Cancellation requested; awaiting acknowledgment and drain",
    cancelling: "Cancelling; waiting for work to drain",
    drained: "Work drained",
  };
  return [
    `${statuses[run.status]} · ${run.phase}`,
    cancellation[run.cancellation],
    ...run.resolutions.map((resolution) => resolution.reason),
  ]
    .filter(Boolean)
    .join("\n");
}

export function requireUI(ctx: ExtensionContext): void {
  if (!ctx.hasUI)
    throw new Error("Orca approval requires an extension-owned interactive UI");
}

/** The first word of `/orca config <target> …`: one stage or tool row, every one of them, or the default rows. */
const configTargets = [...stages, ...toolRows, "all", "default"] as const;
type ConfigTarget = (typeof configTargets)[number];
function isConfigTarget(word: string): word is ConfigTarget {
  return (configTargets as readonly string[]).includes(word);
}
/** The settings keys `/orca config <target>` writes. */
function configKeys(target: ConfigTarget): Array<{
  model: string;
  thinking: string;
}> {
  if (target === "default") return [defaultKeys];
  if (target === "all") return [...stages, ...toolRows].map(stageKeys);
  return [stageKeys(target)];
}

/**
 * `/orca`: the workflow's one slash command. `new` starts research and an
 * interview, `list` selects a run and moves the session to its worktree,
 * `status` reports on the active run, `retry` opens the blocker discussion,
 * `archive` hides a drained run, `init` and `doctor` set up and diagnose
 * worktree provisioning, and `config` chooses the per-stage model and
 * thinking defaults. Execution never starts from here: every verb
 * either edits conversation targets, settings, or loads context, and the
 * controller is reached only through the `orca_*` tools.
 */
export function createOrcaCommand(
  deps: OrcaCommandDeps,
): DefinedCommand<ExtensionCommandContext> {
  const {
    pi,
    controller,
    getRepo,
    refresh,
    contextMessage,
    loadContext,
    discussResolution,
    enterLaunchedRun,
    doctor,
    availableModels,
  } = deps;

  return defineCommand<ExtensionCommandContext>({
    name: "orca",
    description:
      "Start, select, inspect, retry, archive, and configure Orca runs: /orca <verb>",
    help: (text, ctx, error) => {
      ctx.ui.notify(text, error === undefined ? "info" : "error");
    },
    verbs: {
      new: {
        usage: "<description>",
        description: "research and interview a new idea",
        run: async (rest, ctx) => {
          const description = rest.join(" ");
          // A launch approval re-enters through this verb after the
          // worktree switch, carrying its token instead of a description.
          const token = handoffToken(description);
          if (token !== undefined) {
            await enterLaunchedRun(token, ctx);
            return;
          }
          if (description === "") throw new UsageError("needs a description");
          const repo = await getRepo(ctx);
          const preparation = savePreparation(repo, {
            title: description,
            outcome: description,
            requirements: [{ id: "R1", text: description }],
            nonGoals: [],
            direction: [],
            inputs: [],
            outputs: [],
            constraints: [],
            doubtRule: "prefer-smaller-scope",
            checkpoint: "straight-through",
          });
          selectPreparation(pi, repo, preparation.id);
          loadContext(
            ctx,
            repo,
            "New preparation: research this idea, then interview in this conversation.",
            true,
            "Orca interview started",
          );
        },
      },
      list: {
        usage: "[id]",
        description:
          "pick a run (or take <id>), switch to its worktree, and load its context",
        run: async (rest, ctx) => {
          if (rest.length > 1) throw new UsageError("takes at most a run id");
          const repo = await getRepo(ctx);
          // An explicit id skips the picker: the orca mode's run list sends
          // one for the row the user chose there.
          let chosen = rest[0];
          if (chosen === undefined) {
            const choices = runChoices(repo, activeRun(ctx, repo)?.id);
            if (!choices.length) {
              ctx.ui.notify(
                "No runs. Use /orca new <description> to start new work.",
                "info",
              );
              return;
            }
            const picked = await pick(ctx, {
              title: "Orca runs",
              options: choices,
            });
            if (!picked) return;
            chosen = picked.value;
          }
          const run = manifests(repo).find((run) => run.id === chosen);
          if (!run || archived(run)) {
            ctx.ui.notify(
              "That run is no longer available. Open /orca list again.",
              "info",
            );
            return;
          }
          await ctx.waitForIdle();
          const manifest = loadManifest(repo, run.id);
          if (archived(manifest)) {
            ctx.ui.notify(
              "That run was archived. Open /orca list again.",
              "info",
            );
            return;
          }
          const worktrees = await refreshWorktrees(pi, ctx.cwd);
          if (!worktrees)
            throw new Error("Cannot locate this repository's worktrees");
          const destination = runWorktree(manifest, worktrees);
          const request =
            "Orca run selected. Context only; selection does not authorize execution or continuation.";
          if (destination) {
            const outcome = await switchToWorktree(
              ctx,
              worktrees,
              destination.path,
              async (next) => {
                // Only the replacement context is live after switching. The
                // old pi and stores are stale.
                await next.sendMessage(runSelectionMessage(repo, manifest.id), {
                  triggerTurn: false,
                });
                await next.sendMessage(
                  contextMessage(
                    next,
                    repo,
                    request,
                    `Orca run selected · ${manifest.brief.content.title}`,
                  ),
                  { triggerTurn: false, deliverAs: "followUp" },
                );
              },
            );
            if (outcome !== "already-there") return;
          } else {
            ctx.ui.notify(
              "This run has no worktree yet. Selected it in the current session for status or recovery.",
              "info",
            );
          }
          selectRun(pi, repo, manifest.id);
          refresh(repo);
          loadContext(
            ctx,
            repo,
            request,
            false,
            `Orca run selected · ${manifest.brief.content.title}`,
          );
        },
      },
      status: noArgs({
        usage: "",
        description: "report the active run's status",
        run: async (_rest, ctx) => {
          const repo = await getRepo(ctx);
          const run = activeRun(ctx, repo);
          if (!run) {
            ctx.ui.notify(NO_ACTIVE_RUN, "info");
            return;
          }
          // Read-only: the `orca_run` tool's `status` also renders
          // `report.md`; this verb writes nothing.
          const state = view(run);
          const pending = pendingResolutions(run);
          ctx.ui.notify(
            [
              `${run.brief.content.title} · ${run.id}`,
              runSummary(state),
              ...pending.map(
                (resolution) =>
                  `${resolution.id} · ${resolution.phase} · ${resolution.investigations.length} investigation${resolution.investigations.length === 1 ? "" : "s"} saved`,
              ),
            ].join("\n"),
            "info",
          );
        },
      }),
      retry: noArgs({
        usage: "",
        description: "discuss a specification or planning blocker in chat",
        run: async (_rest, ctx) => {
          const repo = await getRepo(ctx);
          const run = activeRun(ctx, repo);
          if (!run) {
            ctx.ui.notify(NO_ACTIVE_RUN, "info");
            return;
          }
          const state = view(run);
          const olderSpecBlock =
            state.status === "finished" &&
            (state.outcome as { status?: string } | undefined)?.status ===
              "blocked" &&
            state.phase === "Specification";
          if (
            (!state.resolutions.length || state.status === "finished") &&
            !olderSpecBlock
          ) {
            ctx.ui.notify(
              `Orca ${state.status} · ${state.phase}. No eligible escalation. ${state.status === "finished" ? "Retry of terminal implementation, integration, or verification outcomes is unsupported; inspect the report." : "Ask for status, cancellation, or continuation of a drained interruption in this conversation."}`,
              "info",
            );
            return;
          }
          try {
            if (state.owned)
              throw new Error(
                "Run ownership exists; wait for it to drain before retry discussion.",
              );
            if (olderSpecBlock) {
              // Replay the saved rejected candidate into a pending request,
              // without a new revision.
              await controller.start(ctx, repo, run).done;
            } else discussResolution(ctx, repo);
          } catch (error) {
            ctx.ui.notify(
              `Orca retry could not start: ${String(error)}`,
              "error",
            );
          }
        },
      }),
      archive: noArgs({
        usage: "",
        description: "archive the active drained run, keeping its evidence",
        run: async (_rest, ctx) => {
          const repo = await getRepo(ctx);
          const run = activeRun(ctx, repo);
          if (!run) {
            ctx.ui.notify(NO_ACTIVE_RUN, "info");
            return;
          }
          requireUI(ctx);
          if (
            !(await approveDocument(
              ctx,
              "Archive Orca run",
              `Archive ${run.brief.content.title}? Reports, journals, briefs, and worktrees are retained. The run must have drained and have no unresolved owner.`,
            ))
          )
            return;
          archiveRun(loadManifest(repo, run.id));
          selectRun(pi, repo, null);
          refresh(repo);
          loadContext(
            ctx,
            repo,
            "Orca run archived. There is no active run.",
            false,
            "Orca run archived",
          );
        },
      }),
      init: noArgs({
        usage: "",
        description:
          "set up this repository for Orca: check the layout and derive worktree provisioning",
        run: (_rest, ctx) => doctor(ctx, "init"),
      }),
      doctor: noArgs({
        usage: "",
        description:
          "diagnose worktree provisioning and offer to re-derive .orca/setup",
        run: (_rest, ctx) => doctor(ctx, "doctor"),
      }),
      config: {
        usage: "[<stage>|all|default <provider/id> [<thinking>]]",
        description:
          "choose the default worktree and per-stage model and thinking defaults (bare: open the menu)",
        run: async (rest, ctx) => {
          const repo = await getRepo(ctx);
          const def = configDefinition(ctx, repo);
          if (rest.length === 0) {
            const snapshot = await refreshWorktrees(pi, ctx.cwd);
            // TUI only: openMenu rejects elsewhere, naming the mode.
            await openMenu(
              ctx,
              configDefinition(
                ctx,
                repo,
                snapshot && {
                  snapshot,
                  write: async (name) => {
                    await (name === null
                      ? clearDefaultWorktree(pi, snapshot.commonDir)
                      : setDefaultWorktree(pi, snapshot.commonDir, name));
                    await refreshWorktrees(pi, ctx.cwd);
                  },
                },
              ),
            );
          } else {
            const [target, model, thinking, ...extra] = rest;
            if (!isConfigTarget(target))
              throw new UsageError(
                `unknown stage "${target}"; expected one of ${configTargets.join(", ")}`,
              );
            if (model === undefined)
              throw new UsageError("needs a provider/id model");
            if (extra.length) throw new UsageError("takes at most three words");
            const keys = configKeys(target);
            const option = (key: string, value: string) =>
              def.properties
                .find((property) => property.key === key)
                ?.options.some((candidate) => candidate.value === value);
            // Every row of the target accepts the same options, so the first
            // row's check covers the write to all of them.
            if (!option(keys[0].model, model))
              throw new UsageError(
                `unknown model "${model}"; expected ${target === "default" ? SESSION : INHERIT} or an available provider/id`,
              );
            if (thinking !== undefined && !option(keys[0].thinking, thinking))
              throw new UsageError(
                `unknown thinking level "${thinking}"; expected ${target === "default" ? SESSION : INHERIT} or one of ${thinkingLevels.join(", ")}`,
              );
            for (const row of keys) {
              setSetting(ctx, def, row.model, model);
              if (thinking !== undefined)
                setSetting(ctx, def, row.thinking, thinking);
            }
          }
          ctx.ui.notify(renderModels(resolveModels(ctx, repo)), "info");
        },
        complete: (done, word) => {
          const target = done[0];
          const candidates: readonly string[] =
            done.length === 0
              ? configTargets
              : done.length === 1
                ? [
                    target === "default" ? SESSION : INHERIT,
                    ...availableModels(),
                  ]
                : done.length === 2
                  ? [
                      target === "default" ? SESSION : INHERIT,
                      ...thinkingLevels,
                    ]
                  : [];
          return candidates
            .filter((candidate) => candidate.startsWith(word))
            .map((candidate) => ({ value: candidate, label: candidate }));
        },
      },
    },
  });
}
