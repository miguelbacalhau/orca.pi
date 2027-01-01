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

/** Why the setup's lock is not to be had: a pass works it out, or an install or an archive writes one of its files. */
export const SETUP_HELD =
  "the setup of this repository is being worked out or written already";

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
  /** A fix of health that an objective's session was asked for. */
  healthInHub: {
    model:
      "Not run: Orca's setup is fixed in the hub, where what the fix asks is put before the user. Say that in a line, and that they ask for it there; pass nothing on.",
    user: "Not run here: ask for it in the hub, where what it asks can be answered.",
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
      "Not started: the objective is being planned. Its plan is posted in the chat when it is ready, and waits there for the user's approval. When they said to build it once it is ready, that is their approval in advance: record it with obj_start alone, or from the hub with hub_start and `build`. Nothing else can be built meanwhile; when they want the planning stopped, obj_stop does it, or hub_stop from the hub",
    user: "No build started: the objective is being planned. The plan is posted here when it is ready, and the build follows your approval. To give it now, say in the chat to build the plan once it is ready. /obj stop stops the planning.",
  },
  /** An order to build that was sent from Discuss mode. */
  discussed: {
    model:
      "Not started, and nothing approved: the message this turn answers was sent from Discuss mode, which only talks things through. Do not try again in this turn. Say in a line what would be built, and that they order it from insert mode.",
    user: "No build started, and nothing was approved: your message was sent from Discuss mode, which only talks things through. Say it again from insert mode.",
  },
  /** An approval by words that approved a plan already, or are older than the last approval. */
  wordUsed: {
    model:
      "Nothing approved and nothing started: the message this goes by approved a plan already, or the user approved one after it. One message approves one plan. Do not try again in this turn: a plan that waits, or is made now, waits in the chat for them, so say that in a line.",
    user: "Nothing was started: you had approved a plan with that already, or after it. Say it again to go ahead with what there is now.",
  },
  /** An approval by words from before the user took their approval back. */
  wordTakenBack: {
    model:
      "Nothing approved and nothing started: after they said this, the user took their approval back, or stopped what it was for. Do not try again: a plan waits in the chat for them, and is built once they say so again.",
    user: "Nothing was started: you took your approval back, or stopped what it was for, after that. Say it again to go ahead.",
  },
  /** An order for a session that is followed by the code of an Orca from before an update. */
  olderHost: {
    model:
      "Not done, and nothing was changed: this Pi still follows its objective sessions with the code of the Orca from before the last /reload, which cannot carry this order whole. Do not try again, and do not send it with hub_send. Tell the user that quitting Pi and starting it again settles it, or that they say it in the objective's own chat, where it works now: they go in with `/obj open`.",
    user: "Nothing was done: this Pi still follows its objective sessions with the code of the Orca from before the last /reload, which cannot carry this. Quit Pi and start it again, or say it in the objective's own chat (/obj open).",
  },
  /** An approval in advance that nobody gave. */
  aheadNotAsked: {
    model:
      "Nothing done: only the user approves a plan before there is one, and this turn did not come from them. Plan without `build`: the plan is posted in the chat, and waits for them.",
    user: "Nothing was planned: a plan is built without your look at it only when you say so, and this did not come from a message of yours.",
  },
  /** Changes to a plan that nobody asked for. */
  feedbackNotAsked: {
    model:
      "Nothing planned: what a plan is to change is the user's to say, and this turn did not come from them. Do not try again now: say in a line what you would change, and wait.",
    user: "The plan stays as it is: it is changed only when you ask for it, and this did not come from a message of yours.",
  },
  /** An approval in advance taken back for nobody. */
  aheadNotWithdrawn: {
    model:
      "Nothing taken back: the approval in advance is the user's, and this turn did not come from them. Say in a line why it should go, and wait.",
    user: "Your approval in advance stands: it is taken back only when you ask for it, and this did not come from a message of yours.",
  },
  /** A spike ended early for nobody. */
  spikeStopNotAsked: {
    model:
      "Not ended: only the user has a spike ended before it is over or judged, and this turn did not come from them. Do not try again now. Say in a line why it should end, and wait: once they say so, do it without asking again.",
    user: "The spike goes on: it is ended early only when you ask for it, and this did not come from a message of yours. /obj spike stop ends it.",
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
      "Nothing done: no question about the setup waits any more. It was answered, declined or replaced by a newer one. Do not try again in this turn. Say so in a line: once the user asks for a new proposal, health_fix with setup makes one.",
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
  /** A setup pass while another one runs, or while what one proposed is written. */
  setupRuns: {
    model: `Nothing new was started: ${SETUP_HELD}. Do not try again now. Say that in a line; what comes of it is said in the chat where it began, and that need not be a proposal.`,
    user: `Nothing new was started: ${SETUP_HELD}. What comes of it is said in the chat where it began.`,
  },
  /** A fix or a mark of a health item that nobody asked for. */
  healthNotAsked: {
    model:
      "Nothing done: a health item is fixed or marked only when the user asks for it, and this turn did not come from them. Do not try again now. Say in a line what you would do, and wait: once they tell you to, do it without asking again.",
    user: "Nothing was done: a health item is fixed or marked only when you ask for it, and this did not come from a message of yours.",
  },
  /** A setting that nobody asked to change. */
  configNotAsked: {
    model:
      "Nothing saved: Orca's settings are changed only when the user asks for it, and this turn did not come from them. Do not try again now. Say in a line what you would change, and wait: once they tell you to, do it without asking again.",
    user: "No setting was changed: that is done only when you ask for it, and this did not come from a message of yours.",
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
    user: "The spike was neither continued nor ended: the call did not say which of the two.",
  },
  /** What the user said of a spike, without which one. */
  spikeUnnamed: {
    model: "`feedback`, `judgement` and `stop` are about a spike there is",
    user: "No spike was changed: the call did not say which one it is about.",
  },
  /** A spike without its question. */
  spikeUnasked: {
    model: "A new spike needs its `question`",
    user: "No spike started: the call did not say what it is to find out.",
  },
  /** An end with what only a turn takes. */
  spikeEndTurned: {
    model:
      "That ends the spike: `minutes`, `model`, `harness` and `thinking` are of a turn",
    user: "The spike was not ended: the call gave it another turn as well.",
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
  keepsQuestion: ": pass `spike` with `feedback`, `judgement` or `stop`",
  restore: ". When the user asks for it back, hub_archive restores it",
  aheadKept:
    ". The approval in advance is recorded and stands: it builds the next plan as soon as that is ready, so do not ask for it again",
  endOwed:
    ". Once the user says to end one unjudged, you do that: hub_stop with `spike` from the hub, obj_spike with `spike` and `stop: true` in its own session. Then archive again",
  planAgain:
    ". Call obj_plan now, without `build`: the new plan waits in the chat for them",
  endSpikes:
    ". If they say to go ahead without that, call this again with `endSpikes`: it ends what is theirs to judge first, and keeps its code and findings for the planner",
  savesSpike:
    ". Then call this again with `endSpikes`, which saves it before the plan is made",
} as const;

/** What the user reads in the place of such an advice, where they can do something. */
const forUser: Partial<Record<keyof typeof advice, string>> = {
  restore: ". /obj archive --undo brings it back.",
  aheadKept:
    ". Your approval in advance is kept: the next plan is built as soon as it is ready.",
  endOwed: "",
  planAgain: ". /obj start makes one.",
  endSpikes:
    ". To go ahead without, say so in the objective's chat, or end each with /obj spike stop.",
  savesSpike:
    ". Then ask for the plan in the objective's chat: it is saved first.",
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
  // What a call names is refused as `spawn_agent` does: the finding, then the advice.
  const unnamed = /^No agent was started: .*?\.(?= )/.exec(text);
  if (unnamed) return unnamed[0];
  for (const [name, said] of Object.entries(advice)) {
    const at = text.indexOf(said);
    if (at >= 0)
      return text.slice(0, at) + (forUser[name as keyof typeof advice] ?? ".");
  }
  return error;
}
