/**
 * What a tool refuses with when the text it throws is for the model: what to
 * do next, and what not to try again. The user reads another, of the same
 * refusal: what happened and what they can do. A tool throws `refusal(one)`,
 * and its row shows `shownError` of what it threw.
 */
export interface Refusal {
  /** What the tool throws, and so what the model is told. */
  model: string;
  /** What the row of the failed call says. */
  user: string;
}

export const refusals = {
  /** A build that nobody asked for. */
  notAsked: {
    model:
      "Not started: a build starts only when the user asks for it, and this turn did not come from them. Do not try again now. Say in a line or two what you would build, and wait: once they tell you to, call obj_start without asking again.",
    user: "No build started: a build starts only when you ask for one, and this did not come from a message of yours.",
  },
  /** Anything of the hub's that only the user has done, and nobody asked for. */
  hubNotAsked: {
    model:
      "Not done: only the user has this done, and this turn did not come from them. Do not try again now: say in a line what you would do, and wait. Once they tell you to, do it without asking again.",
    user: "Nothing was done: this is done only when you ask for it, and this did not come from a message of yours.",
  },
  /** An archive that nobody asked for. */
  archiveNotAsked: {
    model:
      "Not archived: only the user has an objective archived, and this turn did not come from them. Do not try again now. Say in a line why it could be, and wait: once they tell you to, call obj_archive without asking again.",
    user: "Nothing was archived: an objective is archived only when you ask for it, and this did not come from a message of yours.",
  },
  /** A spike the user did not judge in this turn. */
  notJudged: {
    model:
      "Not ended: only the user judges a spike that waits for them, and this turn did not come from them. Do not try again now. Tell them what it found and how to look at it, and wait: once they say what they make of it, or to skip it, call obj_spike with their words as `judgement`.",
    user: "The spike was not ended: it waits for your judgement, and this did not come from a message of yours.",
  },
  /** A build while the objective is planned. */
  planning: {
    model:
      "Not started: the objective is being planned. Its plan is posted in the chat when it is ready, and the build follows the user's approval of it; obj_stop, or /obj stop, stops the planning",
    user: "No build started: the objective is being planned. The plan is posted here when it is ready, and the build follows your approval. /obj stop stops the planning.",
  },
  /** A plan that waits, and a message that was not sent with it before the user. */
  planUnseen: {
    model:
      "Not started, and nothing approved: a plan waits in the chat, and the message this turn answers was not sent with that plan before the user. It came before the plan did, with another plan or while the plan was not on their screen, from a mode that only discusses, or it is no message of theirs. Do not try again in this turn. Tell them in a line to look at the plan in the chat and to say whether to build it; once they then say so, call obj_start without asking again.",
    user: "No build started, and nothing was approved: your message was not sent with this plan in front of you. Look at the plan in the chat, then say again whether to build it or what to change.",
  },
  /** A second approval by the message that gave one already. */
  planAnswered: {
    model:
      "Not started: this message approved the plan already, and nothing came of that; the plan still waits. It does not approve twice. Do not try again in this turn. Tell the user what went wrong, and that the plan is built once they say so again.",
    user: "No build started: your message approved the plan once already, and nothing came of that. The plan still waits: say again to build it.",
  },
  /** An ad hoc phase that would go on into the installed plan while a newer one waits. */
  planWaits: {
    model:
      "Not started: a newer plan waits in the chat for the user's approval, and `until` goes on into the installed one. Start the ad hoc phase without `until`, which builds it alone, or have the user approve the plan that waits first.",
    user: "No build started: a newer plan waits in the chat for your approval. Approve it first, or ask for the one phase alone.",
  },
  /** The doctor's question, answered by nobody. */
  doctorNotAsked: {
    model:
      "Nothing done: only the user answers the question about the setup, and this turn did not come from them. Do not try again now. Say in a line that the setup's document in the chat waits for their reply.",
    user: "Nothing was installed: the question about the setup is yours to answer, and this did not come from a message of yours.",
  },
  /** No question of the doctor waits. */
  doctorNothingWaits: {
    model:
      "Nothing done: no question about the setup waits any more. It was answered, declined or replaced by a newer one. Do not try again in this turn. Tell the user that /health setup makes a new proposal.",
    user: "Nothing was installed: no proposed setup waits for an answer any more. /health setup makes a new one.",
  },
  /** The doctor's question waits, and the message was not sent with it before the user. */
  doctorUnseen: {
    model:
      "Nothing installed, and nothing decided: the question about the setup waits in the chat, and the message this turn answers was not sent with it before the user. It came before the document did, while another question was the last in the chat, or it is no message of theirs. Do not try again in this turn. Tell them in a line to look at the setup's document in the chat and to reply to it.",
    user: "Nothing was installed: your message was not sent with the proposed setup in front of you. Look at it in the chat, then reply again.",
  },
  /** The doctor's question waits under one that was put in the chat later, which takes every reply. */
  doctorUnder: {
    model:
      "Nothing installed, and nothing decided: another question was put in the chat after the one about the setup, and the user's replies go to that one now. Do not try again in this turn. Tell them in a line to answer or decline the later question first: their next message after that is for the setup's.",
    user: "Nothing was installed: another question came into the chat after the one about the setup and takes your replies now. Answer or decline that one first; your next message is then for the setup's.",
  },
  /** The run was stopped before the reply to the doctor's question was used up. */
  doctorStopped: {
    model:
      "Nothing installed, and nothing decided: the run was stopped before the reply was used. The question about the setup still waits.",
    user: "Nothing was installed: you stopped the run before anything was written. The question about the setup still waits: reply again.",
  },
  /** A fix or a mark of a health item that nobody asked for. */
  healthNotAsked: {
    model:
      "Nothing done: a health item is fixed or marked only when the user asks for it, and this turn did not come from them. Do not try again now. Say in a line what you would do, and wait: once they tell you to, do it without asking again.",
    user: "Nothing was done: a health item is fixed or marked only when you ask for it, and this did not come from a message of yours.",
  },
  /** A fix asked for inside an objective, whose chat shows no question of the repository. */
  healthFixInHub: {
    model:
      "Nothing done: a fix is started in the hub only, the Pi that hosts the objectives, where what it asks is put before the user. Do not try again here. Tell the user in a line to type /health setup, or /health fix and the id, there; from an objective, esc goes there.",
    user: "No fix started: a fix runs in the hub only, where what it asks is put before you. From an objective, esc goes there.",
  },
  /** A stop of a build that does not say when. What follows says the phase it is at. */
  stopUnsaid: {
    model:
      "Not stopped: a build runs, and the call does not say when to stop it. Ask the user in the chat which they want, and call again with what they say. What follows says where the build is and what each way does there.",
    user: "The build was not stopped: it was not said when. /obj stop lets what it works on finish first (a phase up to its commit, or final acceptance), and /obj stop now stops it at once. You can also just say which.",
  },
  /** A spike that is named without what to do with it. What follows says how. */
  spikeUnsaid: {
    model: "Pass one of `feedback` (the user wants spike",
    user: "The spike was neither continued nor ended: the call did not say which.",
  },
  /** What the user said of a spike, without which one. */
  spikeUnnamed: {
    model: "`feedback` and `judgement` are about a spike that waits",
    user: "No spike was changed: the call did not say which one it is about.",
  },
  /** A spike without its question. */
  spikeUnasked: {
    model: "A new spike needs its `question`",
    user: "No spike started: the call did not say what it is to find out.",
  },
  /** A judgement with a timebox. */
  spikeJudgedTimed: {
    model: "A judgement ends the spike: `minutes` is the timebox of a turn",
    user: "The spike was not ended: the call gave it more time as well.",
  },
  /** A stop of what is over by now. What follows says what began since. */
  stopMeantOver: {
    model: "Not stopped: what you meant is over",
    user: "Nothing was stopped: what this was about is over, and something else began since. That goes on; /obj stop stops it.",
  },
  /** A stop after a phase where no build runs. What follows says what does. */
  nothingToStopAfter: {
    model: "Not stopped: only a build that runs has a phase to stop after",
    user: "Nothing was stopped: only a build that runs has a phase to stop after. /obj stop stops what runs now.",
  },
  /** A build cut off at once, which nobody asked for. */
  stopNowNotAsked: {
    model:
      "Not stopped: only the user cancels a build at once, and this turn did not come from them. Do not try again now: stop it after its current phase, with mode after, or say in a line why it should stop and wait.",
    user: "The build goes on: it is stopped at once only when you ask for it, and this did not come from a message of yours. /obj stop now stops it.",
  },
  /** The same of one that is only starting. */
  stopStartNotAsked: {
    model:
      "Not stopped: only the user cancels a build that is starting, and this turn did not come from them. Say in a line why it should stop, and wait.",
    user: "The build goes on: one that is starting is stopped only when you ask for it, and this did not come from a message of yours. /obj stop stops it.",
  },
  /** The planning, stopped for nobody. */
  stopPlanningNotAsked: {
    model:
      "Not stopped: only the user stops the planning, and this turn did not come from them. Say in a line why it should stop, and wait.",
    user: "The planning goes on: it is stopped only when you ask for it, and this did not come from a message of yours. /obj stop stops it.",
  },
  /** An investigation, stopped for nobody. */
  stopInvestigationNotAsked: {
    model:
      "Not stopped: only the user stops an investigation, and this turn did not come from them.",
    user: "The investigation goes on: it is stopped only when you ask for it, and this did not come from a message of yours. /obj stop stops it.",
  },
} as const satisfies Record<string, Refusal>;

/** What a tool says to the model behind its finding: how to go on. The row ends before it. */
export const advice = {
  whichObjectives: ". hub_look without one lists them",
  readAgain: '. Read again with obj_update {read: "objective"}',
  keepsQuestion: ": pass `spike` with `feedback` or `judgement` alone",
  restore: ". When the user asks for it back, hub_archive restores it",
} as const;

/** What the user reads in the place of such an advice, where they can do something. */
const forUser: Partial<Record<keyof typeof advice, string>> = {
  restore: ". /obj archive --undo brings it back.",
};

/** The error a tool throws to refuse with `one`. */
export const refusal = (one: Refusal): Error => new Error(one.model);

/**
 * What the row of a failed call says of `error`, the text the tool threw:
 * the user's words where it is a refusal written for the model, else itself
 * up to what only the model is told to do.
 */
export function shownError(error: string): string {
  const text = error.trim();
  const known = (Object.values(refusals) as Refusal[]).find(
    (one) => text === one.model || text.startsWith(one.model),
  );
  if (known) return known.user;
  for (const [name, said] of Object.entries(advice)) {
    const at = text.indexOf(said);
    if (at >= 0)
      return text.slice(0, at) + (forUser[name as keyof typeof advice] ?? ".");
  }
  return error;
}
