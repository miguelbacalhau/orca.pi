import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { thinkingLevels } from "../../session/agents/api.ts";
import { type Asked, chosen } from "../../session/spawn/api.ts";
import type { ResolvedModels, StageChoice, ToolRow } from "./config.ts";
import type { Stage } from "./contracts.ts";
import type { NamedChoice } from "./objective.ts";

/** What a tool takes for the one agent it starts, each left out unless the user named it. */
export const namedParameters = {
  model: Type.Optional(
    Type.String({
      description:
        "The model for this one agent, as the user named it. Leave it out unless they named one: the configured row's runs then.",
    }),
  ),
  harness: Type.Optional(
    Type.String({
      description: "`pi` or `claude`, only when the user named one.",
    }),
  ),
  thinking: Type.Optional(
    Type.String({
      description:
        "Its thinking level, only when the user named one. What is not offered is refused, with what is.",
    }),
  ),
};

/** Whether a call names any of them. */
export const names = ({ model, harness, thinking }: Asked): boolean =>
  model !== undefined || harness !== undefined || thinking !== undefined;

/**
 * What an agent of the row `name` runs on when `asked` names something of it,
 * judged as `spawn_agent` judges it (`chosen`), and what the record then keeps
 * (`runs`). With nothing named it is the row, and nothing is kept. Where the
 * record has a choice already (`kept`), that is what `asked` changes a part
 * of, and not the row; it is judged again, as the whole name it is.
 */
export function namedChoice(
  ctx: ExtensionContext,
  { models, tools, ignored }: ResolvedModels,
  name: Stage | ToolRow,
  asked: Asked = {},
  kept?: NamedChoice,
): { row: StageChoice; runs?: NamedChoice } {
  const row = { ...models, ...tools }[name];
  if (!kept && !names(asked)) return { row };
  const { harness, model, ...runs } = chosen(
    ctx,
    kept
      ? ({ ...kept, thinking: kept.thinking ?? null } as StageChoice)
      : { ...row, ignored: ignored[name] },
    asked,
  );
  // A level no row can have is the session's own: the agent inherits it anyway.
  const thinking = thinkingLevels.find((one) => one === runs.thinking) ?? null;
  return {
    row: { harness, model, thinking },
    runs: { harness, model, ...(thinking === null ? {} : { thinking }) },
  };
}
