import {
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { errorMessage } from "../../core/notice/api.ts";
import { harnesses } from "../../core/subagents/api.ts";
import { resolveWorktree } from "../../core/worktree/api.ts";
import { harnessChoices, INHERIT } from "../../session/agents/api.ts";
import { userBehind } from "../../session/origin/api.ts";
import { likeliest } from "../../session/spawn/api.ts";
import {
  heardText,
  hearing,
  refreshWorktrees,
  runWorktreeCommand,
} from "../../session/worktrees/api.ts";
import {
  configRows,
  configTargets,
  isConfigTarget,
  saveConfig,
} from "./commands.ts";
import {
  checksAtOnce,
  type ResolvedModels,
  resolveModels,
  rowChoices,
  type StageChoice,
} from "./config.ts";
import { refusal, refusals } from "./refusals.ts";
import { CONFIG_TOOL, configPresentation, toolResult } from "./renderers.ts";
import type { Repository } from "./store.ts";

/** What each row runs on, by its name, and what of that is its `own` rather than the default row's. */
const rowsOf = ({ defaults, models, tools, own }: ResolvedModels) => ({
  default: defaults,
  ...(Object.fromEntries(
    Object.entries({ ...models, ...tools }).map(([name, row]) => [
      name,
      { ...row, own: own[name as keyof typeof own] },
    ]),
  ) as Record<keyof typeof own, StageChoice & { own: string[] }>),
});

/**
 * `orca_config`: what `/orca config` shows and sets, for the session's model.
 * It reads whenever it is asked, and changes only on the user's word, by the
 * command's own code (`saveConfig`, `/git worktree default`).
 */
export function configTool(
  pi: ExtensionAPI,
  getRepo: (ctx: ExtensionContext) => Promise<Repository>,
): ToolDefinition {
  return defineTool({
    name: CONFIG_TOOL,
    label: "Config",
    ...configPresentation(),
    executionMode: "sequential",
    description:
      "Reads and changes this repository's Orca settings, as /orca config does: the harness, model and thinking level each stage runs on, how many objectives may run the checks at once, and the default worktree. Without a change it only reads: all of them, or for `stage` alone what that one runs on and every model and level it may have. A stage's `own` names what is set for it alone; the rest follows the `default` row, as it does again once it is set to `inherit`. It changes something only when the user asks for that, and then at once, without confirming: it is refused in a turn that did not come from them. What it saves holds for what starts from then on; a phase in progress keeps what it began with.",
    parameters: Type.Object(
      {
        stage: Type.Optional(
          Type.Union(
            configTargets.map((one) => Type.Literal(one)),
            {
              description:
                "What `harness`, `model` and `thinking` are for: one stage, `all` of them, or `default`, which the others inherit from",
            },
          ),
        ),
        harness: Type.Optional(
          Type.Union([...harnesses, INHERIT].map((one) => Type.Literal(one))),
        ),
        model: Type.Optional(
          Type.String({ minLength: 1, description: "One that is offered" }),
        ),
        thinking: Type.Optional(Type.String({ minLength: 1 })),
        checksAtOnce: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
        defaultWorktree: Type.Optional(
          Type.String({ pattern: "^[^\\s-]\\S*$", description: "Its name" }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal, _update, ctx) => {
      signal?.throwIfAborted();
      const { stage, checksAtOnce: atOnce, defaultWorktree, ...cells } = params;
      const repo = await getRepo(ctx);
      const read = async () => ({
        stages: rowsOf(resolveModels(ctx, repo)),
        checksAtOnce: checksAtOnce(repo),
        defaultWorktree: await defaultOf(),
      });
      const defaultOf = async () => {
        const snapshot = await refreshWorktrees(pi, ctx.cwd);
        return (
          snapshot?.entries.find(({ path }) => path === snapshot.default)
            ?.name ?? null
        );
      };
      const names = Object.keys(cells).length > 0;
      if (!names && atOnce === undefined && defaultWorktree === undefined) {
        if (stage === undefined || !isConfigTarget(stage))
          return toolResult(await read(), "Settings read");
        const rows = configRows(stage).map(({ name }) => name);
        const now = rowsOf(resolveModels(ctx, repo));
        return toolResult(
          {
            stages: Object.fromEntries(rows.map((name) => [name, now[name]])),
            offered: {
              harnesses: harnessChoices(stage !== "default").options,
              ...rowChoices(ctx, repo, rows),
            },
          },
          "Settings read",
        );
      }
      if (!userBehind()) throw refusal(refusals.configNotAsked);
      if (names !== (stage !== undefined))
        throw new Error(
          names
            ? "Nothing was saved: `stage` is missing, which says what the harness, the model or the thinking level is for"
            : "Nothing was saved: `stage` needs a harness, a model or a thinking level",
        );
      // All that can be refused is, before anything is saved.
      if (defaultWorktree !== undefined) {
        const snapshot = await refreshWorktrees(pi, ctx.cwd);
        if (!snapshot || !resolveWorktree(snapshot, defaultWorktree))
          throw new Error(
            `Nothing was saved: unknown worktree "${defaultWorktree}"; there is ${snapshot?.entries.map(({ name }) => name).join(", ") || "none"}`,
          );
      }
      const said: string[] = [];
      let resets: string[] = [];
      if (names || atOnce !== undefined) {
        try {
          resets = saveConfig(ctx, repo, {
            ...cells,
            ...(stage === undefined ? {} : { rows: stage }),
            ...(atOnce === undefined ? {} : { checksAtOnce: atOnce }),
          });
        } catch (error) {
          if (stage === undefined || cells.model === undefined) throw error;
          const { models } = rowChoices(
            ctx,
            repo,
            configRows(stage).map(({ name }) => name),
            cells.harness === INHERIT
              ? resolveModels(ctx, repo).harnesses.default
              : cells.harness,
          );
          throw new Error(
            `${errorMessage(error)}\nOffered there: ${likeliest(models, cells.model)}`,
          );
        }
        if (stage !== undefined) {
          const [row] = configRows(stage);
          const now = rowsOf(resolveModels(ctx, repo))[row.name];
          said.push(
            `${stage} runs on ${now.harness} · ${now.model ?? "no model"} · ${now.thinking ?? "its own thinking level"}`,
          );
        }
        if (atOnce !== undefined) said.push(`checks at once: ${atOnce}`);
      }
      if (defaultWorktree !== undefined) {
        const heard = hearing(pi, ctx);
        await runWorktreeCommand(
          heard.pi,
          heard.ctx,
          `default ${defaultWorktree}`,
        );
        const text = heardText(heard.said);
        if (heard.said.some(({ level }) => level === "error"))
          throw new Error(
            `The default worktree is what it was: ${text}${said.length ? `\nSaved all the same: ${said.join(" · ")}` : ""}${resets.length ? `\nReset to their defaults: ${resets.join(", ")}` : ""}`,
          );
        said.push(text);
      }
      return toolResult(
        {
          saved: said,
          ...(resets.length ? { reset: resets } : {}),
          ...(await read()),
        },
        [
          `Saved · ${said.join(" · ")}`,
          ...(resets.length
            ? [
                `Reset to their defaults, not offered by the row's harness: ${resets.join(", ")}`,
              ]
            : []),
        ].join("\n"),
      );
    },
  });
}
