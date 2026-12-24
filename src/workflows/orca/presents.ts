import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Presentation, Presents } from "../../core/modal/api.ts";
import { renderPhases, renderSpec } from "./documents.ts";
import { presentedPlan, waitingPlan } from "./objective-planning.ts";
import { loadObjective, loadPlan, objectiveDir } from "./objective-store.ts";
import type { Repository } from "./store.ts";

/**
 * What there is to read beside the conversation of an objective: its plan and
 * its spec, for the viewer (`core/modal`'s `Presents`). Everything is read
 * from the objective's records, as its documents are, never from a chat: an
 * entry there may be an old one, another objective's, or cut.
 *
 * Two things open by themselves. A plan that waits for the user's answer, for
 * as long as its conversation asks it: what is shown is what `presentedPlan`
 * gives for the question that waits, the proposal that was presented or
 * nothing. And the spec, once it was changed while this conversation was
 * looked at: one that was written long ago is not news. The user's keys open
 * either at any time.
 */

/** The objective a conversation is about, and the question its chat asks now, by id. */
export interface Presented {
  repo: Repository;
  key: string;
  asked?: string;
}

/** The keys of normal mode, and what each opens. */
const KEYS = { p: "plan", s: "spec" } as const;

const NO_OBJECTIVE =
  "No objective is open here: its plan and spec show where one is";

/**
 * A value made from files, kept until one of them is another: the viewer asks
 * on every event of a conversation, and the records' writers replace a file
 * to change it.
 */
function kept<T>(make: () => T): (...files: string[]) => T {
  let last: { stamp: string; value: T } | undefined;
  return (...files) => {
    const stamp = files
      .map((file) => {
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        return `${file}:${stat ? `${stat.mtimeMs}:${stat.size}:${stat.ino}` : ""}`;
      })
      .join("|");
    if (last?.stamp !== stamp) last = { stamp, value: make() };
    return last.value;
  };
}

/**
 * What there is to read in the conversation that `at` says is about an
 * objective, and nothing where it says none is.
 */
export function objectivePresents(at: () => Presented | undefined): Presents {
  /** The spec as it was when each objective was first looked at here, by its digest. */
  const first = new Map<string, string>();
  /** The objectives whose spec was another since: it stays news, whatever it says by now. */
  const changed = new Set<string>();
  const spec = kept((): Presentation | undefined => {
    const where = at();
    if (!where) return undefined;
    const objective = loadObjective(where.repo, where.key);
    return {
      id: `spec:${where.key}`,
      title: `Spec of ${objective.title}`,
      text: renderSpec(objective),
      status: "spec",
    };
  });
  const installed = kept((): Presentation | undefined => {
    const where = at();
    if (!where) return undefined;
    const plan = loadPlan(where.repo, where.key);
    return (
      plan && {
        id: `plan:${where.key}`,
        title: `Plan of ${loadObjective(where.repo, where.key).title}`,
        text: renderPhases(plan),
        status: "the installed plan",
      }
    );
  });
  const file = ({ repo, key }: Presented, name: string) =>
    path.join(objectiveDir(repo, key), name);
  const specOf = (where: Presented) => spec(file(where, "objective.json"));

  /**
   * What says which plan waits: the journal, and what `pendingProposal` goes
   * by, the installed plan and the proposals there are.
   */
  const inputs = (where: Presented) => [
    file(where, "journal.jsonl"),
    file(where, "plan.json"),
    file(where, "plan"),
  ];
  /** What waits for an answer. */
  const waits = kept(() => {
    const where = at();
    return where && waitingPlan(where.repo, where.key);
  });
  /** That plan as it was presented, or nothing when its proposal is another by now. */
  const shown = kept(() => {
    const where = at();
    const waiting = where && waits(...inputs(where));
    const plan = waiting && presentedPlan(where.repo, where.key, waiting);
    return (
      waiting &&
      plan && {
        id: waiting.asks.id,
        title: plan.title,
        text: plan.details,
        proposal: waiting.proposal,
      }
    );
  });
  const waiting = (where: Presented): Presentation | undefined => {
    const n = waits(...inputs(where))?.proposal;
    if (n === undefined) return undefined;
    const plan = shown(
      ...inputs(where),
      file(where, path.join("plan", `proposed-${n}.json`)),
      file(where, path.join("plan", `review-${n}.json`)),
    );
    // Only the chat that asks it takes an answer: say nothing else of one.
    return (
      plan && {
        id: plan.id,
        title: plan.title,
        text: plan.text,
        status:
          where.asked === plan.id
            ? `proposal ${n} · waits for your answer`
            : `proposal ${n} · not asked in this chat now`,
      }
    );
  };
  /** Whatever fails to read is nothing to show, and no reason to fail a frame or a key. */
  const safely = <T>(read: () => T): T | undefined => {
    try {
      return read();
    } catch {
      return undefined;
    }
  };

  return {
    keys: KEYS,
    offered: () =>
      safely(() => {
        const where = at();
        if (!where) return undefined;
        const current = specOf(where);
        const digest =
          current && createHash("sha256").update(current.text).digest("hex");
        if (digest !== undefined && !first.has(where.key))
          first.set(where.key, digest);
        const plan = where.asked === undefined ? undefined : waiting(where);
        if (plan && plan.id === where.asked) return plan;
        if (digest !== first.get(where.key)) changed.add(where.key);
        return changed.has(where.key) ? current : undefined;
      }),
    byKey: (key) => {
      const where = safely(at);
      if (!where) return NO_OBJECTIVE;
      if (key === "s")
        return safely(() => specOf(where)) ?? "Its spec cannot be read now";
      return (
        safely(
          () =>
            waiting(where) ??
            installed(file(where, "plan.json"), file(where, "objective.json")),
        ) ?? "It has no plan yet: /obj start plans it"
      );
    },
  };
}
