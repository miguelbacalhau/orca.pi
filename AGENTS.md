# AGENTS.md

Rules for agents working in this repository. The human-facing overview is `README.md`.

## Toolchain

No build step and no `dist/`: Pi loads the TypeScript directly, so `tsc` is typecheck-only.
bun installs dependencies and runs scripts:

- `bun run typecheck` — `tsc --noEmit`
- `bun run lint` — Biome check
- `bun run format` — Biome format, writing in place
- `bun run test` — Vitest on the Node runtime; a file's name runs that file, all its shards
- `bun run ci` — typecheck + lint + test, the same aggregate CI runs

Formatting is Biome with 2-space indentation, repository-wide.

## Tests

`bun run test` takes about a minute on a developer's machine, and CI fails when `bun run ci`
outruns `CI_BUDGET_SECONDS` (`.github/workflows/ci.yml`). Keep it there:

- A process is the dearest thing a test does: a git call costs milliseconds, a real `pi` half a
  second, and a build asks git hundreds of times. Build a repository once per file and copy it
  (`fixture()` in `tests/workflows/orca/fixture.ts`), script agents instead of starting them, and
  start a real process only where it is what the test is about. A suite of builds that is not
  about owned processes runs its git without the gate (`gitUngated` in
  `tests/core/execution/ungated.ts`).
- Never wait for time to pass where an event or a fake timer says the same, and poll with
  `vi.waitFor` rather than sleep.
- Vitest runs the tests of a file one after the other, so a file is as slow as their sum. One
  that takes a worker more than about fifteen seconds gets shards in `vitest.config.ts`
  (`SHARDS`) and imports its `it` from `tests/shard.ts`: its tests are then dealt out over as
  many workers, and naming the file still runs them all. Tests of such a file never rely on
  one another, nor on a `beforeAll` that the earlier ones changed.
- A limit catches a hang; it times nothing. A test has two minutes (`testTimeout` in
  `vitest.config.ts`) and a `vi.waitFor` without a deadline one (`tests/setup.ts`), because a
  busy machine makes every step several times slower and a pass waits no limit out. Set no
  limit on a test or a describe, give a wait a deadline only where the deadline is what the
  test asserts, and never retry a test. A process that a test must see killed sleeps longer
  than the limit (`sleep 600`), so that it cannot end by itself in time. A test that needs
  more than the limit does too much.
- Time a suite before and after changing it (`vitest run <file> --reporter=json`), with the
  machine's load beside the figures.

## Commits

- Use Conventional Commits: `<type>(<optional scope>): <description>`, for example
  `feat(modal): add command completion` or `docs: update project defaults`.
- Do not add co-authors or `Co-Authored-By` trailers to commits.

## Layout

- `src/` — everything that ships. `src/index.ts` is the extension's only entry; `package.json`'s
  `pi.extensions` names it and nothing else.
- `src/core/<name>/` — core modules, one per subdirectory: libraries with explicit inputs, plus
  the substrate and a few leaf registrars.
- `src/session/<domain>/` — the session layer: a domain's read model, its refresh, its voice in the
  chat, and its commands (`worktrees`, `github`, `git`, `agents`, `origin`, `web`, `spawn`, `version`). State that lives as
  long as a session instance and that more than a mode reads belongs here.
- `src/workflows/<name>/` — application workflows. Workflow policy belongs here, not in `core/`.
- `src/agents/<name>.ts` — reusable subagent definitions exporting `AgentDefinition`; they never
  import sessions, workflows, or modes, or register anything with Pi.
- `src/modes/<name>/` — modal-editor modes, the presentation layer on top. A mode owns only view
  state. The substrate's own normal, insert, cmd, shell, and pick modes stay inside `core/modal`.
- `themes/` — the one package directory Pi auto-discovers.
- `stubs/no-claude-binary/` — the empty package the `overrides` install in place of the Agent
  SDK's bundled `claude` binaries. It ships; nothing imports it.
- `demo/<name>/` — manual harnesses, loaded only by a `demo:<name>` script; never reached from
  the entry.
- `tests/` — Vitest suites mirroring `src/` without the `src` segment (`tests/core/<name>/`), plus
  `tests/demo/<name>/`, `tests/themes/` for the shipped themes (validated against the installed
  pi's theme schema), and `tests/rpc/` for Orca in a real `pi --mode rpc` child, a hub that hosts
  others included. Nothing under `tests/` or `demo/` ships.

## Layers

Imports point downward only: `core` ← `session` ← `workflows` ← `modes`. Each layer may import
any layer below it and none above, tests included; `agents/` is importable from `session/` and
`workflows/` only, and imports nothing of `modes/`.

1. **Core is pure in the sense of no hidden inputs, not of no I/O.** A core function receives
   everything it reads as an argument: an `Exec`, paths, commits, a snapshot, a `signal`, a
   session id. It never reads a store, never takes an `ExtensionContext` or an `ExtensionAPI`
   beyond the `Exec` capability, and never touches `ctx.ui`. UI libraries (`picker`, `menu`,
   `layout`, `notice`, `chat`, `subagents`' transcript view, `conversation`) may use pi's component types and theme. The
   process-state registries anchored on `globalThis` (see Rules) are the documented exceptions.
2. **`defineStore` is called only by** session modules (domain read models), workflows (their
   own runs), and modes (view state, if a mode ever needs a store).
3. **A store's owner is its only writer.** It exports a read-only view (`readonly(store)` from
   `core/state`: `get` and `subscribe`) plus named operations (`refreshWorktrees`, `setDefault`,
   `refreshIndex`, …). Consumers never call `set`; only the owner's own tests seed it.
4. **State lives at the lowest layer all its consumers can reach.** Mode-only state stays in the
   mode. Shared read models go in `session/`, organised by domain, not by screen.
5. **A session module fills its read model in `session_start`** from a durable source, or fills
   it lazily from one on first use when filling it costs too much per switch (`session/github`).

## Module boundaries

A core module is one of two kinds:

- A **registering module** registers something with Pi and has `core/<name>/index.ts`
  default-exporting a wiring function `(pi: ExtensionAPI) => void`, which the root entry imports
  and calls. These are the modal substrate (`modal`) and eleven leaf registrars that hold no
  read model (`footer`, `header`, `answers`, `mentions`, `rules`, `skills`, `shell`, `files`,
  `thinking`, `claude-provider`, `notifications`).
- A **pure library module** (`picker`, `menu`, `layout`, `command`, `questions`, `rpc`, `state`,
  `workflow`, `execution`, `provision`, `subagents`, `conversation`, `notice`, `chat`,
  `theme`, `worktree`, `github`) registers nothing and has no `index.ts`. Its value is its `api.ts`; any
  registration it offers, like `registerNotices`, runs only when its caller's wiring calls it.

Across a module boundary, a module is consumed only through its `api.ts`, by relative path with an
explicit `.ts` extension (`../<name>/api.ts`, `../../core/<name>/api.ts`). Never import
`component.ts`, `store.ts`, `types.ts`, `registry.ts`, or any other internal file across a boundary.
The one exception is the root entry, which imports wiring functions from `index.ts` files. Inside a
module the boundary does not apply: a module's own tests import its `index.ts` and internals
directly, and are the only code that may seed its store.

Session modules and workflows consume agents through `../../agents/<name>.ts`. A mode has no
`api.ts` unless something outside it consumes one. Session modules, workflows, and modes that
register with Pi follow the same `index.ts` wiring shape as a registering core module.

## Wiring order

The root entry calls every wiring function explicitly, in a fixed order, and nothing is
discovered at runtime. Registering core modules go
first, then session modules, then workflows, then modes, then `modal` last: its `session_start`
wiring adopts whatever editor factory is already in the slot as its delegation base, so
anything that installs an editor must be wired before it. Within a pi event, handlers run in
wiring order, each waiting for the one before: a session module's `session_start` has filled its
read model before a workflow or mode reads it. `tests/index.test.ts` pins the exact call
sequence through a recording `pi` stub; extend it whenever a wiring line is added.

## Orca workflow

`src/workflows/orca/` is the one workflow; `README.md` describes it for users. Its unit of work
is the objective. It registers three commands, split by one rule: `/orca` is about the repository
(`init`, `config`), `/health` about what is wrong with its setup (`status`, `setup`, `fix`,
`done`, `dismiss`, `reopen`; bare it opens the `h` view), `/obj` about an objective (`new`,
`open`, `close`, `start`, `stop`, `status`, `spike`, `archive`; bare it opens the `o` view). A
tool is an agent's way to a command and begins with its name: the conversation tools work on
the loaded objective and are named `obj_*`, health's `health_*`. Where things live:

- Records: `objective.ts` (schemas, derived state, pure), `plan-validation.ts` (the planning
  gate's rules, pure), `documents.ts` (the Markdown, pure), `objective-store.ts` (the only
  writer of `.orca/pi/objectives/<key>/`: every write validates, journals, and re-renders the
  documents). Derived state is computed, never stored. `baseline.json` holds the checks a loop
  ruling accepted as red at the objective's base; entries are only added.
- An objective is its idea, kept as typed, and its spec: the outcome, requirements `R*`,
  non-goals, constraints `C*` and design points `G*` (`spec.md`). Each numbered list stores
  the highest number it gave, so a removed entry's id is never given again. A phase cites the design
  points it realizes; the plan stores a digest of each when it is installed, and a pending
  phase whose points changed is refused until replanned. A final acceptance journals the
  digest of the intent it judged (`intentDigest`), and verification is pending again once
  the intent is another. `evidence` on a decision or a design point is in neither digest
  nor the execution spec.
- A done phase may be `dropped`: the id of the decision of the user's by which its work is no
  part of the delivery. Only a plan sets it, approved like any other (`validatePlan` lets a done
  phase gain that one field, by a decided decision that is not `own`, and never lose or change
  it), and nothing infers it from git. The phase stays in `plan.json` as a record. What
  counts phases, or goes by what they realize, promise or said, goes by `keptPhases`, and what
  only asks whether anything is still to be built goes by the state, which stays `done`. What
  takes a phase's acceptance as running or as evidence goes by `countedAcceptance`, which leaves
  out a fix phase's copy of a dropped phase's command, told by the id `copyId` gave it and by what it
  runs; a fix phase still to be done may not keep one, and does not start with one that the
  repository's checks asked for too until they lost it (`copyStop`). No
  phase still to be done depends directly on a dropped one. Through a done phase that stays it may:
  that one's work stays, and a refusal would leave no way to plan on it. `intentDigest` has the dropped ids, so a plan that
  drops one makes the final acceptance pending. Nothing reads the decision again once the plan is
  installed: reopened or changed, it brings no phase back, and the work comes back as a new phase.
- A phase of a plan may retire checks (`retires`): ids of earlier phases' commands and of the repository's
  checks, each with why. Only the planner writes any and the plan's row says it: a phase that a build adds by
  itself (an ad hoc or a fix phase) comes without. It holds once the phase is done, for the id and what it
  ran together (`isEnded`), since a plan or `checks.json` may have another check under the id by then. So
  the planner names the command too (`ran`): `validatePlan` refuses an entry whose id runs another, wherever
  it was copied from, and has every id of the very same command named. `countedAcceptance` leaves out the plan's commands, and the
  loop's `inForce` the repository's, once, as an attempt's options and contract are made: a phase
  that retires one of the gate runs without it already, and there may be none left. A fix phase also runs
  without what the acceptance that it repairs found obsolete. Hand no attempt the list as the file has it.
  A build never writes that file: its end says that the list is out of date (`outdatedLine`), and an
  archive takes them off it (`retireChecks`), whatever its outcome, each where the commit of the phase that
  ended it is in the trunk (`inTrunk`: by its id or, since a rebase gives another, by author, author date and
  subject). Never ask that of the branch: one put back on the trunk has the trunk's tip and none of the work.
- No legacy shapes. Bump `VERSION` in `contracts.ts` for an incompatible record (and
  `GENERATION` in `loop.ts` for an attempt): one of another version is refused by name and
  never migrated or read leniently. Remove a dead field or name; do not keep a shim. An event
  type that is gone needs no schema: an attempt's journal that still has it reads as it is.
- `withRecords` is the per-objective records lock: every write of the intent, the plan, the
  journal and the spikes takes it, and whoever reads the records to decide and then acts
  does both inside it. It is synchronous, reentrant and innermost: await nothing under it.
- `objective-owner.ts` alone answers who may write an objective: the session that owns it, through
  a lease in its records directory (`session`), apart from the executor and records locks. The
  lease is the process's: each extension instance is asked whether it needs it (the objective is
  loaded, a loop or a spike runs, an action is in flight), and it goes once none does. So an
  action a replaced session left running may still write: its lease lasts until it settles.
  Whatever changes an objective runs in `during`: `objTool` sees to it for every tool call that its
  `reads` does not except, `onLoaded` for the commands.
  A command that waits for idle does so before `onLoaded`, which decides the objective. Load only
  through `load` in `index.ts`. `/git worktree remove` asks through `registerRemovalClaim` and holds
  every objective that may own the checkout, unreadable ones included (`holdCheckout`); no other
  work on them runs beside it. A refusal over a held lock goes through
  `ownedElsewhere` or `executorRefusal`, which tell a dead owner's lock, not stale yet, from a
  live one's.
- An objective session is a background `pi --mode rpc` in the objective's worktree that a hub,
  the user's own Pi, hosts. `objective-host.ts` launches, tracks and stops them; they belong to
  the process and end only when it quits (`beginQuit`: a key that quits, or `session_shutdown`
  with reason `quit`), or with it, through the gate. A session's code reaches the host only by `objectiveHost()` and sets its one
  listener again at each `session_start`. `core/rpc` is the client of any Pi over RPC and knows
  nothing of objectives. The lease alone says who owns an objective: the session claims it itself
  and announces each step (`announce`), and the host keeps no record of its own. A session is
  only the objective's chat: the objective is its records, from which every session loads it.
  Each session is a Pi session file of its own in the log root, `<key>-<YYYYMMDD-HHMMSS>.jsonl`
  (`objective-conversations.ts`), which Pi alone writes, and the latest by that name is the
  objective's conversation (`conversationFile`): opening continues it, and with none a new one
  is made. Nothing in the records names one, a name is matched whole, and a file counts only
  when it begins as a session of Pi's, so neither another key's file nor a recording is taken
  for one. Whoever reads it on a tick asks `conversationFile`, which lists the log root only
  when a stat says it changed. `/new` in a room is `ObjectiveHost.renew`: the new file is made
  first, the session is stopped in order and the next launch waits for its end, as after any
  stop, so the lease is never two sessions'; `Visits.renew` refuses it while anything runs that
  the end would cut off (`endsWith`, the worktree's setup, what is on its way to the session,
  which is every request of the user's that changes it (`handing`), and the session's own
  word), and takes no words. Pi never replaces the session inside the process: `HOSTED_REFUSAL` stays for that.
  Whatever a new chat must be told is told from the records, never because an older chat had it.
  A hub holds the `launch` lock until that claim, so two never start on one conversation, and
  sends nothing before the session owns its objective and its Pi has answered a request.
  Nothing restarts a session, and opening one starts nothing but the research of an objective
  this hub created (`ObjectiveHost.created`), while its conversation is empty (`beginsObjective`),
  the records hold no research and no `/new` gave it that conversation. That first turn is part
  of `beside` from when it is due until Pi has it (`firstTurn`).
  The host is the object, and so the code, of the load that made it, which a `/reload` after an
  update does not replace: it says which Orca that was (`orca`), and a session that can host asks
  first of all as it starts (`tellStaleHost`) and tells the user to restart Pi. Never replace a
  host: its sessions run. What a newer load calls on it may be missing there, so use nothing of it
  before that. One without `renew` keeps conversations where this Orca does not read them:
  `Visits.run` launches nothing through it and follows what it runs.
- The input talks to one conversation: the hub's, or that of the room the user is in
  (`core/modal/room.ts`, which knows nothing of objectives). What is typed leaves the input only
  through a `Target`, taken when the key is pressed: what comes of it later goes there, wherever the
  user is by then. A mode uses `mode.target`, a command of the command line the `target` it is run with, and never
  `pi.sendUserMessage`. What was typed in a room is never handed back to Pi as a line: what the hub
  does for it is a call. A mode or a command of the command line heeds rooms by declaring `inRoom`; any other is
  refused in one. The editor runs every key it passes on in the context of its conversation
  (`press`), so a late submit, paste or `setText` finds it; what comes with no context is the hub's.
  What the hub asks waits until the user is out (`held.ts`), unless they started it from the room
  (`inRoom()`).
- What there is to read beside a conversation, a plan or a spec, is drawn by the editor's viewer
  (`core/modal/viewer.ts`), which knows neither: the conversation's host says what (`Presents`:
  `presentInHub` for Pi's own chat, `Room.presents`), and `viewerChanged` whenever that may be
  another thing. `presents.ts` is Orca's, from the records alone, never from a chat. The viewer
  never takes the focus, a question or a key outside normal mode, where a mode's entry key wins;
  give it no key with `alt`. Beside Pi's own chat it is a column of Pi's fullscreen layout, put
  into Pi's private `layoutRoot` (`beside`): only where that has the shape `parts` knows, as a
  root that draws as Pi's own when Pi prints it, and put back when Pi replaced it (`columnStale`,
  asked by each frame, acted on after it). In a room it is drawn inside the room's screen, which
  stays as wide as the terminal. On a Pi upgrade, `tests/core/modal/viewer.test.ts` says whether
  the layout is still the one it knows.
- A selection with the mouse is Pi's, in its fullscreen mode alone, and Pi keeps it to a column
  only in a scroll view of its own layout with no overlay shown: a room's screen is an overlay,
  and the input and the head of the document's column are no scroll view, so there it takes
  whole rows. `core/modal/selection.ts` (`confine`) keeps one to the area it began in, which the
  editor says anew whenever it is asked (`areas`: the text in the input's box, a room's chat and
  the document beside it, and the two columns of Pi's own chat with a document, found in
  `Viewer.box` from Pi's `currentLayout`, and not while a mode's screen covers them). An area's `id` names whose conversation and which
  document it shows, so a selection ends when that is another, as when the area moves. One of
  Pi's own in a scroll view no area ends: the editor resets it as the user goes into a room or
  out, as a mode's screen comes over Pi's chat and as the document on screen becomes another
  one (`endSelection`), and never otherwise. Pi hands
  an editor no renderer but a reference (`createInteractiveTuiReference`): a proxy on which
  nothing can be defined, and behind which Pi replaces the renderer as the user changes the TUI
  mode. So the wrappers are on the class of Pi's screen, as `core/chat` has its own: Pi's own
  is kept there under a `Symbol.for` key and put back first by whoever wraps next, a load after
  `/reload` included, so they never stack, and when the last renderer is let go of (`free`, at
  `retire`). On a renderer itself is only who says its areas (`HELD`), set on the real one
  (`behind`): a renderer without it is Pi's as it was. Every frame asks `follow`, which moves
  that to the renderer of the moment and takes it off the one that went. The wrappers:
  `handleSelectionMouseEvent` picks the area at the press, `getSelectionPoint` keeps every
  point in it, `getSelectionColumns`, which Pi asks to paint and to copy alike, cuts a row to
  it, and `getSelectionBounds` drops a selection whose area is not on screen as it was. They
  read `previousScreen` and `renderedOverlayLayouts` too, and for a double click
  `selectionDragged` and `selectionInitialRange`: Pi takes a release where the word begins for
  a click, and a word begins at its first letter. Only where all the methods are as it knows
  them (`wrap`, by their arguments as well, and all or none), and never over a selection in a
  scroll view of Pi's. Whoever lets go ends a selection that was kept to an area, since with
  Pi's own back it would be whole rows. An area is chosen only where the overlay under the
  pointer is its own (`over`) and, for the input, where the screen has its borders (`holds`),
  since where the editor stands is worked out from what is around it. A new part of the screen
  that should keep a selection is added to `areas`, never as a wrapper of its own. What is
  copied from the input's area while it shows the draft is the draft's own characters between
  the two ends, without a break where a line only wraps (`Area.typed`, `typedIn`, through a
  fifth wrapper, `getActiveSelectionText`). That reads Pi's `Editor` as its own `handleMouse`
  does (`state.lines`, `lastWidth`, `scrollOffset`, and its wrapped rows by whichever it has:
  `buildVisualLineMap` up to Pi 1.10, `getVisualLayout` since), and only for the draft as the
  last frame drew it (`drawnOf`, taken right after its `render`), for rows of the screen that
  have the very text the draft has there (as Pi writes it: `asDrawn`), each going on where the
  one before ended: an editor
  of another shape, a mode's own line, something drawn over the draft and an edit that no
  frame drew yet are copied as their rows, Pi's way. Keep those comparisons: they are what
  makes the copy never more than what is highlighted. On a Pi upgrade,
  `tests/core/modal/selection.test.ts` says whether the hook still holds: it hands the editor
  Pi's own reference, sends the installed Pi's screen the mouse as a terminal does and reads
  what it copies and paints.
- `objective-visits.ts` is the policy of an objective's room: where each kind of input goes, its
  questions, and what the screen says. The host keeps only what a reload must bring back: the
  drafts, the histories, where the user is and what the sessions' extensions say in the footer.
- What an objective does is said by `standingOf` (`status.ts`) alone, from facts that
  `objectiveStanding` gathers: the room's first row, the `o` view and the picker show its row, and a
  build is `buildLabel` in the footer too. A new surface or state goes through it. What runs
  beside the conversation is named there, before `working`: a build, the planning, the research,
  a spike, an investigation. The research and a spike are told by their locks (`researchLock`,
  `heldSpikes`). Both read through `lockHolder` (`store.ts`), which `lockHeld` is too: a lock of
  an older build, one whose owner does not read and what is no lock at all are nobody's, and
  it never throws, since a build reads the state. Change what counts there, so a dead
  process leaves nothing that reads as running once its lock is stale; a spike's lock that was
  taken after its turn began, by the journal, is a sweep's and no turn (`runningSpikes`). An
  investigation has none, and is told by the session that runs it (`kind` of a `Beside`, `tellInvestigating` for the
  objective loaded here). Whatever new runs there gets a lock or a `kind`, never a match on
  `what`, and its indicator in the footer under a key of its own (`research`, `spikes`), which
  `session_start` clears.
- The derived state reads two locks beside the records (`runsOf`: `planning` and `researching`,
  only while no plan is installed). Whatever keeps a state keeps what the records and git said
  and applies the locks apart, at each look (`stateWith` of `readAtTip`, as the list's row
  does): a lock is in no stamp, so none asks git anything, and `objectiveSignature` has every
  lock a surface reads.
- A question an objective puts to the user is an entry in its chat, and waits while the input stays
  theirs (`objective-questions.ts`): the plan's is the only one an objective asks, and it shows the
  phases alone (`approvalSummary`, with no hint of the key: `renderDocument`), the whole document
  being its `details`. An ordinary message
  answers it. The model reads the message and calls `obj_start` when it clearly orders the build: that
  judgement is the model's, and the tool's description says how. What is not its own to say is that
  the user is behind it: `obj_start` approves the plan that waits only on `userOrder()`
  (`session/origin`), the user's own words, which none has in a turn that did not come from them or
  that answers a message from Discuss mode. When nothing says that the plan was before them
  (`userSaw`) it is built all the same, and the answer and the row say which plan it was and that
  (`unseen`). `/obj start` approves the plan that waited as it was typed, and only shows one that
  came after (`at` of `waitingPlan`). The hub's start carries the user's words, the id of their
  message and where the journal stood as it was sent (`HubRequest`), and nothing else a hub sends approves. `userSaw` still binds a reply to the
  doctor's proposal and to a pull request's draft, which are done only for a message sent with that
  very question. So the question's id is taken at
  the key press (`Origin.question` in the editor: `core/answers` for the hub's chat, `Room.asking`
  for what a room shows) and goes with the submission. The editor gives a key only the question that
  its frames have drawn for a moment (`see`, `read`), none under a screen, none under a mode's `note`
  (`asked`): one that came just before the key, or that no frame drew, is not what the user
  answered. In a room it is drawn when the rows had some of its entry (`Room.drew`, from the
  conversation view's own frame) or the document beside the chat is of it; once read it stays read
  while it is the one that waits, wherever the chat is scrolled to and whatever came under it. Pi
  does not say which rows of its own chat it draws, so there a plan that waits counts as drawn: a
  known limit.
  Pi lets nothing ride on a message either, so `core/answers` keeps what was sent with which
  question by its text, under one rule: a message is what was sent only when its text is those
  very words, or what `core/mentions` made of them and said so (`rewriting`, asked before it awaits anything; the one rewriting of
  ours), never when they are merely in it; noting or taking one removes that one alone; and where
  the same text waits more than once, rewritten or not, and not with the same question, none of
  them had one and all are used up. `sentWith` notes at the key, `arrive` as Pi takes it in (a client's prompt over RPC
  gets the question shown then, before any other extension rewrites it; what an extension sends
  gets none, and takes nothing that was noted), and `questionBefore` when the message reaches the
  model, once, which is where `userSaw` comes from. What a template or another extension made of
  the words is no message that was sent, and has no question. A hosted session shows no question of its
  own (`showQuestion`) and takes only what its hub hands on: `ObjectiveSession.fromUser` says the
  question right before the words (`HubRequest`'s `sent`, for a question the session says it asks),
  with no other send of the user's between the two, and the session keeps it for those very words
  as they reach its Pi (`handOn`), until the hub hands on something else: nothing else the hub
  sends touches it. After words that Pi did not take, the next ones say theirs first, were it
  none, until Pi took the words of the last send that said one (`unsure`).
  Never go by the text of a message for whether it approves, and never look
  for a question in what the hub says. An order made once is done once: a start that was asked for
  before the last recorded approval is refused (`answeredSince`), but not while that very plan
  still waits, since nothing came of it.
  Whoever asks keeps the question in a record under an id that stays, asks again from that
  (`askPlan`: as the objective is loaded or its lease taken, and after `/tree` or a compaction,
  which withdraw it first, by the selected key alone, and ask again only with the lease
  (`assertHeld`); it is posted only when the chat has not the entry as it would be posted now, and
  an approval that was cut off is told once), and
  journals the approval, with the user's own words, before its effect (`plan-answered`) and then what
  came of it: one without that still waits, and never goes on by itself. An approval installs the
  plan and grants its one build (`installApproved`); nothing installs a plan without building it,
  so a plan of which no build could begin, or go up to its `until`, is refused before the approval
  is recorded (`StillWaits`), by the rules a loop starts by (`untilRefusal`, of `loopRefusal`'s own
  parts): only one that still holds, since one that is out of date is retired first
  (`plan-outdated`), and `/obj start` plans again. The
  plan's row, `Building plan N`, says an approval once its build began (`begun`): the `obj_start` that made it leaves no row
  (`told` in its `details`), and one that approved nothing or failed keeps its own.
  `plan-answered` still reads with the `option` that a numbered answer wrote, which nothing looks at.
  What is shown and what is installed is checked to be the very proposal that was presented
  (`shownProposal`). While an approval is taken (`approve` in `index.ts`) it holds the objective
  (`ANSWER` in `ObjectiveOwner.hold`): no other action begins, only what reads or stops goes
  through (`free`), and the session's end waits for it (`answering`). The session announces what
  waits to its hub (`announceAsked`, under a status key that an Orca from before does not read).
- The user may approve a plan that is still to come: `approved-ahead` in the journal, with their
  words, the id of their message and `until`. `aheadOf` alone says whether one stands: the
  last, unless they took it back (`ahead-withdrawn`) or a plan was installed on it, by the journal
  or, where that was cut off, by `plan.json`. So a newer one replaces it, only an installation uses
  it up, and what failed, was outdated or could not be built leaves it, as do feedback and the
  session's end. It
  is recorded only on `userOrder()`: by `obj_plan` or `hub_start` with `build`, and by `obj_start`
  while a planning pass runs, never by a parameter that says what the user said, and never while a
  build runs. `obj_stop` with `approval`, and the user's stop of the planning or of a start (never
  `stopAll`), take it back (`withdrawAhead`), and record that also when nothing stood: an order from
  before it may still be on its way. A plan it stands for is posted without a question and then goes
  through `approve` like any other (`buildAhead`), with the words that were recorded, so every
  rule of an approval holds. When that cannot be, the plan asks after all and the chat says why.
  What the review found and nothing resolved holds nothing up, and is told in the plan's row
  (`planBuilding`). Loading an objective plans nothing: it only goes on with a plan that was
  presented after the word and cut off before its approval was recorded (`cutOffAhead`), once a
  session.
- No surface asks about a plan while a build runs: its end does.
- A message of the user's approves once: `voidedBy` (`objective-store.ts`) is the one rule, on every
  path that installs a plan or starts a build. An order is their message's id (`userMessage`) and how
  far the objective's journal went as that was sent (`position`, kept with the message as its
  `mark`): never a time, since times tie and clocks move. It is void once they took back or stopped
  something after that, and once another message, or this one, had a plan approved. What the same
  message asks for again changes nothing but one more `until`. Every phase a message named is recorded, with
  its approval or as `build-limit`, before anything that may fail, and holds for whatever that message
  starts (`limitsOf`); where two messages meet, each sent before the other was recorded, those of both
  do, until a later message lifts them. No phase number is compared: `firstLimit` takes the one that the
  plan comes to first, once there is one. Every start by an order goes through `startBuild`, and the
  user moves the limit of a build that runs by one too (`moveLimit`); the model alone never does. A
  change they want in the plan is made before anything more of the old one is built (`wanted` in the
  records, `planFirst`, `lastPhase`): only the phase in progress goes on. A withdrawal and a stop are
  always taken, the hub's too and while an approval is carried out (`free`, `takeBack`), but that a
  session writes nothing of an objective another one owns: what runs is
  cancelled first and the journal written after, which the approval reads right before it records the
  answer (`assertHolds`).
- Two things of a hosted session need the user (`needsOf`): what it asked and waits with, whatever
  runs meanwhile (`asked` in `objective-view.ts`, the one place for a new kind of such a question),
  and a finished reply they have not read, once nothing else of the objective runs. The host hears a
  turn's end by itself (`ObjectiveSession.reply`): the model signals nothing, and no text is
  searched for a question. The line a reply is shown by (`excerptOf` in `reply-excerpt.ts`: its last
  line that asks, without Markdown's marks, else its last) is chosen for the eye alone: decide
  nothing by it. Being in the room reads it (`Visits.read`), and after that it is "your
  turn", in its notification too, which stays (see the `objective` source). A turn that failed or was aborted is no reply. The session says what runs beside it before
  its turn is heard to end, and a result counts as running until the turn that tells it began
  (`HeldResults.pending`): otherwise the user is called for a moment, and told, for nothing.
- Whatever would end a build asks `runningBuild`: a live process holds the executor lock, whether or
  not it beats. A command that would end something asks nothing: without its flag it refuses, names
  what runs and prints the line that goes ahead (`/obj close <slug> --stop`), and with the flag it
  ends what runs when it is given, the approval in advance too, as a stop does. A stop the hub's model asks for names its build by identity (the
  lock's token), and covers that alone. What else a
  session runs beside its conversation is `beside` in `index.ts`, which a hosted one announces to its
  hub: whatever new runs there is added to it.
- `/obj` typed on the command line and the `o` mode's keys call the `/obj` handler (`SlashAlias.run`), never through Pi's queue,
  which loses the key that `movable` compares with. Nobody awaits such a call, and it may outlive its
  session: `runCommand` ends it quietly, `tell` reports what nobody waits for, and `assertLive`
  keeps it from beginning anything on the objectives, which are its successor's.
- The `o` mode decides nothing: a key that acts gives an `/obj` line with the objective's key to
  `mode.target`, and the verb refuses what may not be. A key acts only on what is selected on
  screen: a selection that vanished is not replaced, and while another screen is read none acts.
  Its keys are declared in `panel.ts` (`listKeys`, `detailKeys`, `transcriptKeys`), from the facts
  of the frame, so the last row and the mode never differ in what a key does: `X` is offered only
  for a session this Pi hosts, `enter` in the details only with a row under the cursor, `tab`
  only to a list that has a box and rows. The details begin with the cursor on `firstPhase`
  (`pointDetail`), each time another objective's are shown, and `esc` there is one step, to the
  list. A read that fails is said in the box (`failed`, or `note` on the list's last row for
  details that did not read), never in a toast, and the view never closes by itself.
  `followObjectives` drives it: the session's
  one-second tick and the host's events compare `objectiveSignature`, only while somebody follows.
  What the view comes to show is added there, as a stat or a cached read, never as a poll of its own.
  An objective under the cursor is read on every such change, so what is slow in it is kept by what it
  rests on, each apart (`keep`, `answering` and `lastWords`): a recording that grows asks git nothing.
  What git is newly asked about an objective must rest on `refsOf`, or that ref is added there.
- The status beside the list follows the frame: the key the last one drew it for (`watched`) is what is
  read, once the cursor rests, and what `Shown.detail` names. It is kept by key, so none is drawn as
  another's, and it neither holds back a key nor touches what `reread` and `opening` go by. `boxes` in
  `panel.ts` alone says how the list and the status share the screen, by `withPreview` as in every mode. A clock
  on screen goes on by the `looked` of `followObjectives`, never by a timer or a read. Only the first
  read of a visit and `r` look the repository up (`repositoryOf`).
- Which objectives wait for the user is a state, and the `objective` source of the notifications
  says it (`Visits.waiting`; see Rules): never a line in the chat, the hub's or any other. An
  objective of the repository the hub is in (`VisitDeps.repo`; the host has every repository's,
  and keeps the others' for when the hub is back there) is one notification, any but the one the user is in, by the one thing of it that
  waits (`waitsOf`): what it asked, before a reply that is unread, before what ended there last
  and is not seen; then what is seen, the reply before the end.
  A build that the hosted session ran (`owned`), a session that ended by itself, what a tool of
  the hub asked in vain (`lose`) and a problem its session told of while nobody was in it are
  kept in `Notes.unread` until they are over. Being in that room ends none of the first two: it
  marks them `seen` (`seeUnread`), as it reads a reply (`Reply.read`), and the row is back, dim,
  when the user leaves. A row is seen only when all it says is: a question never is. Having it on
  screen in the `o` view reads and sees nothing. The two that no standing shows are `unseen`, and are
  said whole in the room as the user comes in (`Visits.looked`), which is their end. A reply's
  row goes with the reply (its next turn clears one that was read, another takes its place, its
  session is busy or over) or by `x` (`Reply.hidden`), which changes nothing that goes by
  `read`: the `o` view's standing and the hub's news. `x` takes what the row says and all of
  the objective that is seen, never what is unseen under it or came since the frame (`covered`,
  `hides`: a reply that was read is covered also while something runs and no row says it, and so is
  one whose turn is not over, `ending`). `waitsOf` takes the needs and the reply from one look
  (`needsWith`, `standingOnce`). Only an unread reply has `needsOf` look at a lock; a lock that
  cannot be looked at for a read one means no row of that reply, and nothing else. A
  row's `revision` tells what is noted apart by `identity`, never by its time or words, and of
  an archived objective `x` takes the one problem the row says, `enter` all it says whole. `/obj open` of the key that is
  loaded here goes into that room only while the host runs a session of it, or keeps an ended
  one and this session does not own the objective (`keeps`): a session that owns it stays its
  conversation, which has taken that session's place: what was unread is over, and said there as its room would (`readUnread`). What ended is over
  too once the user closed that session or archived the objective (`retire`, over the host's
  notes and before a stop is awaited, so that a command a reload overtook still does it:
  whatever else ends an objective for them calls it; it also settles the news nobody took in
  yet, `told`, never the model's `heard`, and hands back the problems the session told of,
  which a close settles not: the command says them in its own answer and only then takes them
  off, `saidProblems`, so that one whose session a reload replaced leaves them unread: of an
  archived objective they alone stay, as a row whose `enter` says them whole, since nothing of
  it opens), or once the same began again (`outdate`: a
  build whose start the journal has after that very end, running or over, by where the two are
  in the journal and never by their times, which a clock set back puts out of order, nor by the
  lock, which a build holds a moment longer than its end is written; an end the journal has not
  is kept; a later launch that is up. A later end
  of the same kind takes the place of the earlier one. `/new` in a room is neither: a build's
  end stays over it. It runs as something is noted and as the list is asked for, which is how a
  build that another Pi began is heard of, and reads the journal only while a build's end is kept); the news for the hub's model stays. All of it is made
  anew from what the host keeps, the news with when each was noted and whether it was seen, so
  a reload says the same and brings nothing back that was dismissed. What a hub missed while it reloaded waits since it
  happened, where the host says when (`since`: a reply's `at`, the session's end, the journal's
  time of a build's end); a question has no such time and waits since it was noted. A host from
  before an update has neither field, and no `seen` or `hidden` either: read them through
  `unreadOf` and `notedAt`, and take an absent mark as not seen and not hidden. Whatever makes
  an objective's row another calls `tellWaiting`.
- A question takes no key before the user paused (`pickTakesKeys`), with it on screen and the
  editor holding the keys: whatever they press until then goes on to the draft it came over, or
  nowhere. `esc` is no, but on what a room's conversation asks (`PickRequest.room`) it goes out and
  leaves the question waiting.
- What moves the user into or out of a room later than the key that asked for it checks
  `movable(whenGiven())` first: whoever moved or types since stays, and reads which command goes in.
- `core/conversation` is what another Pi's chat would show: a model (`Conversation`) and its view.
  The saved entries are the record: a row of one is made from it alone, and after a refresh the
  model equals one attached afresh. An event only fills in what no response holds yet, by the
  order in which Pi saves and sends (top of `model.ts`). Prefer a row gone for a moment to code
  that matches harder.
  Everything it keeps is cleaned and bounded as it comes in (`retain.ts`). It draws through
  `core/subagents`' transcript view, the one scrolled drawing of a session, and knows none of Orca's
  types: whatever a session of ours writes into its chat must have its renderer in
  `objectiveRenderers()` (`renderers.ts`) too, since Pi lets nobody ask for the registered ones.
- A row of an `obj_*` or `hub_*` tool is drawn by `toolPresentation`, through `callRenderers`
  like every tool of ours. `ROWS` in `renderers.ts` says which tool's calls leave no row
  (`hidden`, by the arguments alone, so that one never shows while they stream in) and whose
  failure is one line (`brief`): a new tool that only reads, or whose errors the model answers by
  itself, is added there, and its summary stays one line. What a row shows is `details`, never
  what the model receives. The calls that write the objective (`WRITES`) share one row per reply,
  which `writesLine` makes from the one line each has: keep `decisionRow` and `objectiveChanges`
  in the shapes it reads. The hub's rows are registered as the extension loads
  (`registerHubRows`), since its tools come only with a session and Pi draws a resumed chat
  before that.
- A notice is an entry that never changes, so what several of them say together is worked out
  when the chat is drawn: a build's finished phases and its decisions (a notice with `decision`)
  are one row in the place of the first (`phase-rows.ts`), which in Pi's own chat is the only one
  that returns a component, since Pi keeps an empty row above whatever an entry's renderer
  returns. What the model does by itself parts no such run (`EntryJoin.across` in a room); what
  is put before the user does. A row that says less until it is opened keeps that in `closed`
  beside the whole `text`, which every other reader of a notice takes (`onNotice`, a room's
  lines): the plan's row and the build's end (`endClosed`) do. Without
  it a closed row is the first line of the text, and of a warning or an error all of it. Add what a row goes by as a field
  of the notice, never by reading its text; an entry of an older session has none and draws as
  it did. Whatever a build decides is told by `tellDecision`, so that some closed row counts it;
  the end's row says the number only where the chat lacks one of them. A context message that only
  repeats a notice is sent with `display: false`, as a build's end is, unless the notice was not
  written.
- An agent's log is drawn as a chat would be, by that view alone (`claude-calls.ts`,
  `written-reply.ts`): the transcript and the recording keep what the agent said. `chat` leaves all
  of this out, for a conversation of the user's.
- `objective-launch.ts` gives a session its whole extension list (`--no-extensions` and one `-e`
  each): the hub's own Orca by real path, then whatever else Pi would load there, without any other
  package named `orca.pi`. Finding them only reads files. It never writes a trust decision, but goes
  by the one the user stored for that worktree, or else for the hub's directory in this repository,
  and never by the trust the hub runs with. With neither, and nothing there that Pi asks about, it
  passes no flag and Pi decides, so that `.claude/skills` load as in a Pi started there. It refuses an Orca that lies in a worktree of the
  repository the objective is in. So with `.pi/extensions` loaded, this repository's own objectives
  cannot be hosted: start the hub with an Orca installed elsewhere and `--no-approve`.
- `--orca-objective` makes a session an objective's (`hostedObjective`). Whatever would replace
  such a session or load another objective in it is refused with `HOSTED_REFUSAL`: give a new
  command of that kind the check. What the hub itself says goes through `fromHub`, never
  `fromUser`: only what the user typed counts as theirs, and may run a command. The session holds
  a hub's message until it is idle, so it never joins a run the user is behind.
- The hub's model has the `hub_*` tools (`hub-tools.ts`), `hub.md` as a section of the system prompt
  and the limits of its `edit` and `write` (`editRefusal`). `registerHub`
  registers all three as a session starts, only where it is a hub: a terminal that can host sessions,
  outside every objective's worktree. The tools read the records and, but for `hub_new`, `hub_archive`, a `hub_close` with `stop`
  (which takes an approval back) and a `hub_stop` where no session runs (which ends a spike or takes
  an approval back), all under the hub's own lease, never write
  them: a start and a stop (`stop` for a build, `halt` for all else) are asked of the session (`HubRequest`), a kind of their own that no
  message can become; it makes every check, and says whether it plans or builds. It cannot know who
  is behind the hub's run, so `hub_start` checks `userBehind` right before it asks. A stop names its build by the
  lock's token. A gate keeps the model from acting on its own idea and never
  stands against what the user said: what is theirs to order (approving, ending, cancelling) has a
  tool that acts while `userBehind`, by a command's own code, for every verb that does more than move
  the user's screen (give a new one a tool, or a parameter of one), whose refusal tells the model what to do once told, and never
  that only the user can, by a command. What cannot be done, or would destroy work, is still
  refused, with what stands in the way. `health_answer` and `git_pr_answer` pass a reply on, and act
  only for a message of theirs sent with that very question before them. What a session says reaches the model as bounded JSON fields only.
  What is new of an objective is one list in the host (`Notes`), over every launch of its session:
  `newsOf` adds to it, and `lose` what failed after a tool returned. What of it is the user's is taken in up
  to `told` (`Visits.note`), and the model is told, with the user's next message and never by a turn of its own, up to `heard`: from
  when a tool of this conversation asked something of the objective, over a reload and a worktree
  switch, until another conversation takes its place.
- `obj_update` replaces a list only with the `revisions` its read returned (`listRevisions`), so
  whatever returns a whole list returns them too. The tools that write the spec, the decisions
  or the plan, and those that steer a loop, run `sequential`.
- Discussion: `objective-session.ts`, `objective-research.ts`, `objective-tools.ts`, and
  `conversation.md`, the instructions every context message carries; it names only tools that
  `index.ts` registers. `objective-interview.ts` and `interview.md` are the spec interview
  (`obj_interview`, a tool only), refused while a phase is active or a loop runs. Both ask in
  prose, which ends the turn: the user's next message is the answer, and no tool asks for them.
  Every agent that reads, looks or judges has a shell beside the read tools (`inspectionTools`), and
  so an MCP server's tools on the `claude` harness: those that `ask` runs, the reviewers and the final
  inspection, health's validator and the setup agent. That it changes nothing, in the repository
  or in a tracker, is its prompt's rule (`lookingInstructions` in `agents/instructions.ts`, and what
  research, the inspection and the validator say of their own place), not the tool list's. Give none of
  them `edit` or `write`.
- Spikes: `objective-spike.ts` and `agents/spike.ts`, on the `spike` row, a tool row like `setup`
  that no attempt manifest freezes. A spike is `spikes/S<n>.json`, with its own lock taken under the
  records lock. Its scratch worktree is created exclusively under a random name with its identity
  recorded; cleanup removes that directory and registration and no other. `sweepSpikes` settles what
  a dead session left, before each new spike and in an archive, which refuses while another session
  runs one (this session's are stopped first). Only the user has one stopped early, by
  `/obj spike stop` or by `obj_spike` with `stop` while `userBehind`: both are `endSpike` of
  `ObjActions`. An undrained scratch worktree is never removed automatically. Whatever removes a
  spike's worktree saves its code first (`saveCode`: `saveWork` on a ref of the spike's own,
  without its notes file), writes the ref into the record, and keeps the worktree when either
  fails or something still works there. The ref is for reading: nothing merges, moves or removes it.
  A spike the user judges (`judge`) is `waiting` once its agent answered: no process, no lock, not
  in `spikes.active` and so no part of `beside`, its worktree kept. Only `SpikeRunner.continue`
  (another turn there, or in a worktree made again from its ref) and `SpikeRunner.end` take it from
  there. `sweepSpikes` leaves it, and an archive refuses while one waits (`spikesOwed`): the user
  judges it or ends it unjudged with `/obj spike stop`. A later turn that comes to nothing leaves
  the earlier findings and waits again (`endSpike` with an `error`). The judgement is the user's:
  `obj_spike` takes one only while `userBehind`. `planningRefusal` refuses until it is judged
  (`spikeOwed`), or until the user says to plan without them: `endSpikes` of `obj_plan` and
  `hub_start` ends each by that same code and marks it `forPlan`, by which the planner and
  `planIdentity` take it though nothing cites it (`planSpikes`). That is the first part of the
  planning pass (`endOwedSpikes`), so whatever stops the pass stops it, and one that goes on or may
  still write fails the pass. `sweepSpikes` marks one it abandons with code of it on a ref. `runs` is the harness, model and
  thinking level that were named for a spike, an investigation or the research, judged by
  `namedChoice` through `spawn_agent`'s `chosen`, and absent when it is the row's. A later turn of
  a spike goes by it, and changes a part of it, never of the row; the whole name is judged again. A
  cell of a row whose stored value is not offered any more (`ignored`) is refused there, not replaced. Everything that ends a turn or a spike goes through `settleScratch`: a worktree
  marked undrained is never removed, one whose making was cut off (`preparing`) is never saved,
  and only a turn's own end signals what works there: `sweepSpikes` signals nothing, since what a
  dead session left and what the user started since cannot be told apart. A turn's end is in the
  record before its cleanup (`settling`), so a sweep ends a spike cut off there as its turn ended;
  `removeSpikeScratch` marks the record (`removing`) before anything is deleted, and from then on
  nothing saves what is there.
  A cited spike reaches the build as a `SpikeReference` under `SPIKES_NOTE`, never as direction
  (in a plan alone, what it found about how to measure is evidence that acceptance goes by):
  the planner and plan reviewer get those the design and decisions cite (in `planIdentity` too),
  a phase's attempt freezes those behind what the phase cites in `contract.json` (`spikes`, absent
  when none, so an attempt without them replays as before and needs no generation), its
  implementer reads them and its reviewer only their `faked` (`ReviewContext.faked`).
- Every temporary checkout Orca makes is named through `scratchName` (`core/worktree`), whose
  `orca..` git allows in no branch name. `readSnapshot` keeps those in `scratch`, apart from
  `entries`, so nothing that lists worktrees offers one; add no other marker.
- A planning pass and an audit read in the objective's own worktree (`withCheckout`), and only
  while `ownAt` says it is exactly the commit in question: registered here, this repository's
  from the inside, on the objective's branch at that commit, nothing uncommitted, no executor
  lock. Whatever is no sure yes is a snapshot, as before. Nothing is asked of the worktree but
  to be read: no lock, no setup, no record, no sweep, no signal, and nothing refused to whoever
  works there. That is said of Orca and the agents' tools, not of the project's own hooks on the
  `claude` harness, which run there as for an implementer: what they leave uncommitted means a
  snapshot. So it is looked at again once the agents are gone, and a pass whose tree moved
  runs over in a snapshot (`moved` says what needs none): a body may run twice. What git ignores
  is no part of that, since a test that an agent runs writes such files. The worktree has the
  secrets, so its agents have no web: research, which has it, and a baseline comparison stay in a
  snapshot. Add a condition to `ownAt`, never beside a caller.
- `withSnapshot` compares the checkout before and after each of its agents (`checkoutState`), and
  runs its body over in a new one, once, when an agent changed it.
  It removes its worktree however its body ends, so leave no evidence only there. Its record
  (`.orca/pi/snapshots/<name>.json`, beside its lock) stays until it is verified gone, and
  `sweepSnapshots` tries again before each new one. Spikes, snapshots
  and spawned agents end in `scratch-checkout.ts` (`core/worktree`): only the
  directory of the recorded identity and its registration are removed, never a prune, nothing that has
  a terminal is signalled, and what works there, or a system that does not say, puts the removal off.
- Planning: `objective-planning.ts`; the planner agent is `agents/spec.ts` on the `spec` row. It and the
  plan's reviewer get `projectChecks`, what Orca runs by itself. That a plan repeats none of them, in a
  longer command least of all, is their prompts' rule: never parse a command to find one.
- Execution lives in `loop.ts`. One executor holds the objective lock. Each phase uses
  `objective-spec.ts`, the shared retry and evidence handling in `runtime.ts` and the review
  and commit cycle in `pipeline.ts`. Keep checkpoints bound to their inputs and the staged tree.
  A phase has one implementer (`Runtime.implementer`): a session on the `implement` row that
  takes the implement turn and every fix turn after it, each a journaled step under one
  schema, and that the run's scope owns, not a step's. A fix turn is complete in itself; a
  session that lacks the phase (a new one, or one whose context was compacted) gets the resume
  brief. A turn that did not complete, whatever cut it off, is asked for again, with its whole prompt
  unless its session still holds that, and to continue the partial work (`checkPartial`): no half
  change goes to checks or review. Reviews and every other stage stay one-shot.
  A review's diff names a deleted file without its content (`--irreversible-delete`), since a
  prompt that fills the model's window leaves no room to answer; such a review has a step name of
  its own (`deleted-by-name`), so an attempt that asked for it in the older way goes on.
  Bump the integer generation in `contract.json` for incompatible attempt behavior. Refuse an
  incompatible active attempt before writing. Retired run directories are outside this workflow.
  What a finished attempt of an earlier generation left for the user is still read: `lastAside`
  takes the `set-aside` of any generation that had one (`ASIDE_SINCE`).
  A loop started with an ad-hoc phase stops at it unless `until` names a later one; the phase is
  numbered under the records lock and refused while one is active. A stop only shortens a loop.
- A phase that is set aside leaves the worktree to the others (`set-aside.ts`): its work goes to a ref
  of its own, by a temporary index, and is compared with the worktree before anything there changes
  (`core/worktree/saved-work.ts`). The `set-aside` event says that all of it is in git; only then are
  files moved, and only paths that are as one of the two trees has them. What is only staged has a ref
  too, since the index is replaced. Keep that order: a resume goes on from it at any point. Nothing removes or replaces such a ref.
- A round of reviews commits by one gate (`gate` in `pipeline.ts`), over what is left open once its ruling is
  made: what was declined or accepted holds nothing back any more, and the tree that was just reviewed is
  committed without another review of it. What a decline leaves open below that is repaired and reviewed.
- Whatever is ruled after the last review has to end the phase: `rulingOptions` offers nothing else.
  A phase's report is written before its state (`LoopExecutor.end`).
- Whatever of ours runs the repository's checks does it in the objective's turn, `Runtime.inTurn`
  (`commands` is), or `takeCheckSlot` outside a loop. `check-slot.ts` is that queue across
  processes. Take a turn for a whole suite, never with the records lock held or an agent running,
  and before the clock of what it runs starts, and end it with `endTurn`, which keeps it while a
  process of it lives. What ends in the queue is no attempt
  (`checks-wait` without its `checks-turn`).
- An agent that failed on its provider throws `AgentOutage`, and a build waits and asks it again
  (`Runtime.outlast`), `OUTAGE_WAITS` times in a row at most: whatever asks an agent in a build
  goes through it, holding no turn and no lock. An attempt that met one is not counted (`outage`),
  unless it then failed by itself or its waits ran out (`outage-over`). Only the harness says what an outage is (`harness/outage.ts`): `certain` when it
  is known to pass, `doubtful` when it may as well last, which gets `DOUBTFUL_WAITS` of those waits
  only, and none when nobody knows it. No failure text is matched above it. Between phases
  `validateModels` throws one for a login out of reach, and the loop waits the same.
- A build keeps the machine awake from its start to its end (`awake.ts`, on macOS a `caffeinate`
  bound to the process), and lets go through a wait as long as an outage's get (`restful`). Whatever
  new makes a build wait for long goes through its `pause`, and nothing but a build holds it. Tests
  never start the tool: `ORCA_AWAKE=0` in `tests/setup.ts`, and an `Awake` with a fake process.
- A row is a harness, a model and a thinking level (`StageConfig`). `session/agents` owns how a
  stored row resolves (`resolveRow`, `defaultChoice`), so the commit and pull request drafters
  read the default row as `config.ts` does. The harness options, `Harness` and the manifest
  schema all derive from `core/subagents`' adapter registry. An attempt's manifest freezes
  only the rows it can use, resolved and checked (`validateModels`) when the attempt is
  created, before its phase becomes active. A resumed attempt and its baseline comparisons
  run on the frozen rows, never on the settings as they are since.
- Settings are written through `core/menu` only, which holds the file's lock from the read to the
  write (`changeSettings`): decide on what is stored inside it.
- What the chat shows by an entry the model does not hear of, so `note` (`index.ts`) tells it, as a
  line that begins with `[Orca]`, at once and by no turn. Never hold one for the user's next
  message (`nextTurn`): Pi puts that after their words, which then read as if they came first. The
  one of a plan (`waitsSays`) stands alone, is told again after `/tree`, and says nothing of which
  message was sent before it: no timing tells that, and `obj_start` knows (`unseen`). The context a
  session begins with is made as its first run begins (`startsWith`), not queued as it starts.
- A planning pass ends, and lets go of its lock, once its plan is posted: `plan-presented` in the
  journal binds that to the proposal's digest and to the tip, requirements, decisions and
  installed plan it was made for, and `waitingPlan` reads what waits from there alone. The approval
  (`installApproved`) checks all of it again under the records lock, then installs the plan and
  grants its one build. The repository's checks are beside that (`checks` of the event), not in the
  identity: where others are there now, only `validatePlan` says whether the plan still holds
  (`holding`), and the user is told which changed. An event without `checks` is from before, and has
  them in its identity. One that waits and still holds is shown again without a pass. A review is
  reused only for the very proposal it read with the very same checks, and never after feedback. A revision answers each finding
  (`answers`, taken off before the plan is validated, kept in `proposal-reviewed`). Those are the
  planner's word: say what the plan was changed for, never that a finding is solved. Loading or reporting never grants
  execution.
- `LoopExecutor.start` begins nothing once a plan or proposal is another, or a planning pass ended,
  while it got ready (`planSeen`, taken before any wait).
- A planning pass runs beside the conversation (`PlanningRunner`), bound to no turn and no
  tool call. So whatever it was made for may change under it: `planObjective` compares before its
  plan is posted. Whoever starts a build looks at its `active` first. Feedback, or ending the spikes
  that hold a plan, `replaces` a pass that runs: that one is ended, whatever it came to, and the
  next plan is made with all that was wanted since the last one was reviewed.
- An investigation (`InvestigationRunner`) and a spike run beside the conversation too, and tell it
  what they found, as the planning does: a result that begins a turn goes through `HeldResults`, never
  Pi's queue, which the user may clear. The one research pass of a new objective does not: nothing comes before it.
- An objective's session acts on its own objective alone: a worktree, `health_fix` and other
  objectives are the hub's, and its model says so rather than hand anything over. Running a line of
  one process in another's context is what made that unsafe: add no such route.
- A `/reload` leaves the host and its sessions of the class they were made with. An order whose
  request changes is asked only of a session that says it carries it (`takesOrders`), and refused
  otherwise (`olderHost`): an old one drops what it does not know, such as where a build stops.
- `orca_config` (`config-tool.ts`) is the one tool for settings, the default worktree included: it
  reads in any turn, and writes through `saveConfig`, as `/orca config` does, only while `userBehind`
  and only once all that is asked for can be saved.
- An archive and its undo are `ObjActions` of `commands.ts`, which `/obj archive`, `hub_archive` and
  `obj_archive` share, so what refuses one refuses all. Both tools act only while `userBehind`.
  `obj_archive` only checks, and archives at `agent_settled`, since that ends its session: a hosted
  one asks its hub then (`askArchive`), by a status that the host keeps over a reload of the hub, which
  archives that session's objective, in its own repository, and no other. A message of the user's or
  an abort before that takes it back (`toArchive`).
- `obj_stop` cancels at once only while the user is behind the run, and stops nothing that
  started since the model was asked for its reply (`known`). It opens no picker: a call that does not
  say when to stop a build is refused, and the model asks in the chat.
- `/obj start` and the hub's start are `goOn`: it plans when `planFirst` says so or the build throws
  `NeedsPlan` (throw that wherever only a new plan goes on), and never with `--until`. Its `order` has the
  user's words, and says whether they approve the plan that waits (`now`) or the one to come
  (`ahead`). The model has
  two tools for it: `obj_plan`, whose plan the user approves, then or in advance, and `obj_start`, which builds the
  installed plan, or approves and builds the one that waits, only while the user is behind the run
  (`userBehind`), and asks for no confirmation. An ad-hoc `phase` without `until` builds alone
  while a plan waits, and approves nothing.
- Of our commands, only `/obj start <instructions>` and `/obj new` without an idea send the model a
  turn as the user's (`fromUser`). `/obj start` starts the loop itself.
  Whatever else triggers a turn (a new objective's first, a spike's end, a decision for a build) may
  start no build.
- `Decisions.decide` (`decisions.ts`) decides for a build, which asks the user nothing. It always
  returns: the objective's conversation decides in a turn of its own (`HeldResults`) with
  `obj_settle`, or the request's `fallback` does, after five minutes awake or as soon as that turn ends
  without it, fails or cannot begin. It throws only when the build may not go on: candidate, signal,
  lock and lease are looked at right before a decision is recorded or taken from the record (`stands`). Every
  request brings a fallback that is safe without a look, and only options that can be carried out
  from there: `rulingOptions` and `rulingFallback` in `loop.ts` say which, and the tool grants nothing
  else. A question of an implementer (`needs_input`) goes there too, without options: it takes an
  `answer`, by default the narrower reading. `decision-asked` and `decision-made` are events of the
  attempt, the latter before any effect, and a resume takes the one and asks the other anew, under a
  new id for the conversation: what an ended build asked decides nothing for the next. What one leads to
  names it (`answer` of a decision and of a baseline entry) and is found by that, whatever became of it
  since, so a ruling that was cut off completes. What was decided is a decision marked `own`, told in
  the chat once, by its id in the notice (`objNoticed`). What the building agent decides alone (a
  narrower reading, a phase that cannot be built) is marked `own` too. An implementer is shown its readings
  of the phase in the text of each turn (`decidedSection`), never in a step's input, and replaces one by
  giving its id as the `question` (`recordReadings`). The old one stays as a record with `own.replaced`,
  which `settlesNothing` leaves out for whoever judges or plans, and `decidedForYou` for whoever is told.
  Never replace one that the user made or changed, nor another phase's, nor one that the plan or the
  phase's own spec rests on (`bound`). One they changed in anything is theirs: `decide` takes `own`
  off and marks it `taken`, which the intent counts. A list that is read or told goes by `inForce`. What checks and agents wrote goes to the
  conversation as JSON, called data.
- A branch may be rebased or merged into between phases. So decide nothing by the id of a finished
  phase's commit, and take the base a failure is proven against from `currentBase`, once per attempt.
- `outcome.ts` (pure) is the one place that says how a build ended (`endOf`) and that orders, counts and
  words what it decided (`decidedForYou`, `decidedLine`). The last message, the report, the digest, the
  `o` view and the hub's news take both from it, and what is open of an unverified delivery, by its kind
  (`unverified`, `finalGroups`, `deliverySays`, `deliveryLines`). `finalChoice`'s side says the kind of
  each (`openItems`, `kinds` in the report): never tell one by its text. The end is worked out from the records, not from the
  reason's prose, once, as the build ends, and is in `executor-stopped` (`ended`). `own.about` says what
  a decision passes over, for the order; none of Orca's own is left out without being counted.
  `own.refused` is a commit anyway that git refused, written with the refusal. `own.commit`,
  or `own.ref` while the phase is set aside, is written by `recordWhere` before the phase's state, so a
  resume after a crash completes it; `ledHere` says which decisions led to that work. It is for the user
  to read: decide nothing by it. `Finished` takes a final acceptance that is settled for the tip the build
  ends at, which only the build knows. The last message comes before `executor-stopped`, which has `told`
  when the chat took it: what no build told, the next one tells as its own.
- `finalChoice` (`loop.ts`) is the one place that says what comes of a failed final acceptance: a fix
  phase, or an unverified end with all that is open in the report (`final`). It counts from the
  objective's journal, since the build's `executor-started` (`fixesSoFar`), and knows what a fix phase
  was for by the ids in `phase-added` (`open`), never by prose. No fix phase cites, or has to pass, what a
  conflict disputes (`disputedItems`: a check by what it runs, under any id). Its choice is a `decision-made` of the
  attempt and a decision marked `own`, before any effect, and no direction (`isVerifyRuling`) until the
  user has it say something else. What the verifier calls a mere difference counts only for an entry
  that is met and in no conflict (`minorDifferences`); a red check never is one. Of each entry that is
  not met and each blocker the inspector answers one question, whether one more commit could put it
  right (`remedy`): in doubt it could. Where none can (a fault of the commits that are there, past
  conduct, a demand that nothing can meet) the gap is `beyond`: it fails the acceptance, is the
  user's to decide, and no fix phase is for it or cites it (`beyondCommits`). Add no exception for a
  new kind of such a thing. The answer does not count while a red check, neither excused nor in dispute
  nor red for the commits alone, is to prove the entry (`provedRed`). `message` is the one answer
  that holds nothing back, and only where `history` has such a fault with `messageOnly`. What only a
  rewrite of the branch's commits puts right is in `history` too, with the commits. A fault's `checks` are the red
  checks that fail for it alone: they stay red and in the report, and are in no fix phase. Only the
  first inspection names any (`withRest`). An entry that
  nobody judged is in `unjudged`, never among the gaps: it fails the acceptance, and no fix phase
  is for it. One may still cite it as what the repaired phase was built to, which asks for no
  repair. A red check that says nothing of the delivery is in `excused` (the machine's, or an
  acceptance command that a decision, or any check that a done phase of the plan, made obsolete): open, and
  in no fix phase (`beyondCommits`).
  `verifyFailure` takes the verifier's word for it only where what Orca knows allows it: never
  "obsolete" by a decision of a run that a repository's check shares, nor by one that is not decided, and
  by a phase only as `mayOutdate` says. A later acceptance does not run such a red check a second time
  (`obsolete` of `final-assessment`).
  `noted` holds nothing back and is only told (`notes` in the report): a fault that is
  `messageOnly`, with the linter that is red for it alone, and a conflict whose ids are all the
  build's own decisions (`own` in the contract). `final` in the report is of the last acceptance that failed or passed, at its
  `commit`, also where a fix phase follows: only `final-acceptance` says that one is settled.
- What a phase was committed with anyway (`passedOver`) lowers the deliverable until a final inspection
  says that it is gone. It is worked out from the report, never stored: each finding by an id that stays
  (`P1-1`). A contract freezes them (`open`), the inspector is handed them, and one that it says nothing
  of, or says two things of, stays open (`left` in the report). A phase that was dropped since is asked
  about too: its code may still be there. Only a pass with none left restores the
  deliverable (`restoreDeliverable`'s `gone`; a fault in a commit message alone is a note and counts as
  gone), once it is settled: cut off in between, the next start comes
  back to it, since `/obj start` accepts anew whatever is unverified. No fix phase is for one. A red check that was passed over is
  in none of this: it ran again in whatever passes. An attempt without `open` clears nothing.
- A final check with `paths` is left out of an acceptance only by `unchangedChecks` (`loop.ts`), on
  equal digests of `checkInputs` (`core/provision`), which throws wherever it is not sure: whatever
  is no positive answer runs the check, and an abort is an abort. It decides once per attempt
  (`final-inputs`), and a resume takes that. A pass that a later acceptance may go by is
  `final-green` in a final attempt's journal, bound to the command line, the digest and the commit;
  nothing else is kept. The paths are frozen in `contract.json` (`paths`, absent when no check has
  any, so an attempt without them runs all and needs no generation), and only those that
  `checks.json` still has as the very entry the build read (`finalContract`). An acceptance command
  that is the very same one (`commandIdentity`) is left out with it or runs with it, and every
  guard is asked of all their ids. Never left out: a
  check whose id or line (`commandRun`) a phase check has or another acceptance command, one that
  the baseline names, and one that was red
  (`seenRed`): in either run of any final acceptance of the objective, or as a phase was
  committed, by its id or by what it runs, until its line was green on the inputs it has now in an
  acceptance that knew of that red (`red` of `final-inputs`: never a time). That is what lets an
  acceptance with `notRun` restore a deliverable: a check it was unverified for ran green since. An
  attempt since whose beginning something was red elsewhere is not resumed (`finalAttempt`); one
  without `red`, from before an update, is, since it cannot say. What was red is
  read from the journals and the report's phase lines, never from the deliverable's state, which a
  gap or a message lowers too. A record that does not say what was red counts against every check.
  A check that did not run is in `notRun`, never among the results. It is journaled with the
  verdict it stands beside (`final-assessment`, `final-acceptance`), and every surface reads it from
  `verificationOf` (`notRunOf`, `notRunAt`), never from another record: none calls it passed, and
  none links what an earlier run of it wrote. What a check reads beside its paths is
  `CHECK_PROBES` (`core/provision`), not `SETUP_PROBES`, which is the plugin's too.
- A final acceptance runs the very same command once, however many ids ask for it (`sharedRuns`),
  under the first of them. What is the same is said by `commandIdentity` (`documents.ts`) alone,
  which is exact and in doubt says no; `commandRun` reads loosely, and only ever holds a check back
  or a pass off, never shares a result. The journal knows runs. Each id has the result in memory
  (`sharedResults`), with `ranAs` where the run is another's, since the baseline and `fixesSoFar` go
  by ids: `finalCommands` drops no id but a fix phase's copy, line for line. Whatever is told says a run once with who else asked (`byRun`, `runOf`,
  `also`): never list the ids as if each had run. An attempt that an older Orca began has no `once`
  in its contract and goes on with a run for each id: never mix the two in one attempt.
- A final command that is red is run once more before anybody judges it, as a step of its own
  (`final/runs/again`): in the objective's turn, on the same `candidate`, in the suite's order,
  and only those the `final-again` event names, which is written before it and which a resume
  takes. Left out is a red check that fails as the baseline accepted it (`matchesBase` of the
  first run). The second run is the result, green or red, and a stop is no run. Each command's
  result of either run is journaled as it ends (`final-ran`), with the worktree still on the
  branch, which is looked at inside the turn. That event is the first record of a command that
  ran and has where its output is: `check-output` and the evidence file come after it, and are
  made from it again, once each, as a suite that was cut off goes on after the last journaled
  command (`KeptResults`). So a red that was seen is never forgotten, and no command gets a
  third run. One that was
  red and then green is in `intermittent`, never among what passed without a word: journaled
  beside `notRun` and read from `verificationOf` alike (`intermittentOf`, `intermittentAt`), with
  the file that has its first run. It is in no `final-green`, which goes by the first run: the
  same inputs gave both, so they do not decide it. Nor is any other check with the line of one
  that was red there, whatever it read, since `unchangedChecks` goes by the line and not by the id.
- A review's request is also a file of the attempt (`request/<phase>-review-round-<n>.md`), all but the
  diff, for a reviewer whose context was summarized on the way. Prompt and file are made by one function
  (`reviewRequest`), from the same arguments: add a section there. Its path is in the reviewer's system prompt
  (`rereadRequest`, by the request's `instructions`), since a summary takes the prompt, and in no step's
  input. What else runs on that agent, as a baseline's comparison, has no such file and is told of none.
- The code reviewer has a shell to settle a doubt, never to run the suite again, and judges the
  tree it was given: its step completes only when that is as it was checked (`untouched`). What
  it left otherwise is taken out as after an inspection (below), by `ReviewPolicy.restore`, once
  per attempt, and the round is asked again as `<phase>/review/round-<n>/again`.
  It judges the commit message too, by the rules that the repository states and no others
  (`commitRules`, which the implementer looks up as well). The message is in its prompt and that
  file alone, and never in `ReviewContext`, the input of the journaled step; a fix turn is shown it the same way
  (`RepairRulings.message`). A round takes over the review before it only with the same tree and
  the same message (`reusable`), so a message put right without a change of a file is reviewed.
  `stuck` goes by the tree alone: it is about red checks.
- The verifier of a final acceptance inspects: it has a shell to try the
  delivery, and no `edit` or `write`. That it changes nothing, in the repository or in a
  tracker, and leaves nothing running is its prompt's rule (`agents/verify.ts`). Orca ends what
  its shells left running, as every agent's, and nothing else that runs there: the worktree is
  the objective's, where the session's own Pi and the user work. Its request is made by `inspection.ts`, pure, from the step's journaled
  input: the prompt has the brief first, each entry once and whole, the decisions and what each
  check came to, and must stay short, since a harness that runs out of context summarizes away
  the very entries that are judged (seen from about 165,000 characters on; the largest real one
  has 73,000). So whatever grows with the phases, the reports or the output is a file in the
  attempt's `request/`, whole, which the prompt's index names: never put such a thing into the
  prompt, and never cut one there without the file that has all of it. `brief.md` among them is
  for an inspector that lost the text. It is handed what the implementer of each done
  phase said (`builderReports`: the `summary` of every turn completed under `plans/` of the
  last of the phase's attempts that has any, the phases by when their last turn ended), read once
  per attempt and journaled (`builder-reports`), so a resume
  hands it the same. Its step is `INSPECTION`, `final/appraisal`, and no name that an older Orca's
  had: an attempt with one of those goes on, and is left behind only once that verifier had
  answered (`finalAttempt`), with whatever was decided on what it found, nor does a second look take
  over from one (`inspectedHere`). Change what the step is handed,
  or `verificationSchema`, only with a new step name or a generation. The step completes only
  when the inspector left the worktree on the branch and as it was checked (`untouched` in
  `Runtime.agentStep`), so no answer of one that changed it is ever replayed. A worktree it
  left otherwise (`InspectorChanged`) is put back once per attempt (`restoreChecked`): all of
  it goes to a ref first (`saveWork`), `inspection-restored` says so, and only then are files
  moved (`moveWork`) and the chat and the report told (`tellRestored`, again as an attempt goes on
  that was cut off before): whose the changes were is unknown, so say that they may be the user's. The inspection after it is a step of its own, `final/appraisal/again`, with
  its own attempts. `step` in that event says whose inspector it was, so a resume replays the
  other step under the name it had. Never when the branch or its tip moved, or what is there is more than plain
  work in files since the inspection began (`plainWork` before anything is saved, `keptWhole`
  before anything is moved: add a doubt there), and the second time the build ends as before. A resume with the worktree
  changed is refused before any of this (`worktreeStop`). It gives a verdict on every
  requirement, design point and constraint. One that it marks `unread`, since it has the text no more
  and could not read it again, is no verdict, whatever its `met` says, and what else it says of that
  entry does not count (`withoutUnread`): only the answer's own field says so, never its prose nor
  the harness's word that it compacted. What `coverage` lacks (`leftOut`) is asked for once, in
  a step of its own (`final/appraisal/rest`, by the same way, `inspected`, and so under every rule
  here), with the same request and the ids in `judge`. `withRest` takes from that answer only what
  is about those. Ask no third time. After a fix phase that changed nothing (`already-satisfied`)
  the next attempt on that tip is a second look (`secondLook`, `again` in its contract): it takes
  over what the one before it left in `judged.json`, runs only what was red there, once, but for
  what the commits alone fail, and
  asks the inspector for the entries that were open, but for a gap that is `beyond`, and, by an id
  each, for what else was (`open`), and nobody when the runs settled all. An excuse by the machine is not taken over,
  since the command ran again. `lookedAgain` takes from the answer only what is about those, and what it says
  nothing of stays open. In every doubt whether nothing else changed all of it runs. `by` in the assessment says what was
  found by trying (`Gap.tried`, said in the report's open items).
- The spec stands alone (`specAlone` in `agents/instructions.ts`, `conversation.md`): whoever
  plans, builds or judges reads it and no issue. The implementer records in its `summary` what
  it ran in the product, which is all the inspector is handed of it.
- Final acceptance covers the whole delivery at one tip: read whether it is due through `readAtTip`,
  say it with `verdict`, and check the tip that was shown again through the session GitHub provider
  right before anything is published (`recheck`).
- `/git pr create` publishes nothing: its draft is an entry in the chat that asks (`session/github`'s
  `draft.ts`, the entry being its only record, found again by `restoreDraft` wherever a plan is
  asked again), and `git_pr_answer` passes a reply on. Its word opens nothing: `answerDraft` opens only
  while `userBehind`, only when the message was sent with that very draft before the user
  (`userSaw`), and only what the draft showed, at the commit it was shown for, after every check a
  publication had before. A changed draft is a new question: its id ends in a digest of all that
  is acted on (`draftDigest`), checked when it is restored and when it is answered (`intact`).
  Its title and text are normalized once, as it is posted (`normalized`), before they are hashed.
  Whatever drafts, opens or marks ready first takes the one fresh look (`freshPullRequest` of the
  store): the repository probed again, what was cached of another one dropped, a list GitHub gave
  just now, the branch's own pull requests asked for by its name, and no choice among several
  of them. Right before the push everything must have answered: that no pull request is open,
  the objective's delivery, and last of all, after every call to the network, where origin
  pushes to. The recorded commit is what is pushed, to `origin` by name, so that no address is
  in an argument or an error, and whatever a failed git or gh call says loses the credentials of
  its URLs before it leaves `core/github` or `core/worktree` (`withoutCredentials` of
  `core/notice`), and so does what a verified script or check printed, where it is captured
  (`verifySetup`), never the script itself. The reply is used up once
  publishing begins: `beginDraft` says so in the chat before the push, and a run stopped before
  that publishes nothing and leaves the draft waiting (the tool's `signal`). Whatever then ends
  without an open pull request, a session's end included (`restoreDraft` finds the entry), is
  said from a look at GitHub (`afterCut`), in words that claim nothing before it: what GitHub
  does not say is "may be pushed" or "may be open" (`leftPublic`, kept in the next draft and its
  decline), never "nothing was".
  What the model hears of a question in the chat (a draft, the doctor's) goes with `ask`
  (`core/answers`' `tells`), handed over once as its next run begins and only while the question
  still waits; never queue it in Pi, where nothing takes it back. Final acceptance runs for a pull
  request only where it is to be ready, said before it starts; a draft says that it is unverified.
- Health (`README.md`, Health) is `health-store.ts` (signals and entries, pure over a directory),
  `health-runner.ts` (the one validator of a directory),
  `health-evidence.ts` (the throwaway folder of copies), `health.ts` (the `health_signal` tool and
  the session's validator) and `agents/health.ts`, on the `health` row, a tool row. Whoever
  notices only files a signal and is told nothing back; filing never fails or holds up its
  caller (`noteHealth`, `Runtime.note`), and the list an agent is handed is loose, so a note that
  came out wrong costs no turn. A build's agents note in a `health` list that
  `health-notes.ts` adds to the schema they are handed and takes off their answer before
  anything reads it: no step's identity and no record holds it, so it needs no generation.
  The validator holds `health/validator` for as long as its session lives, never in a hosted
  session or outside a terminal, is no part of `beside`, and keeps nothing in memory that is
  not on disk: stopped anywhere, its signal waits for the next holder. Its shell is for searching
  the copies; what it would ask of the originals, Orca copies into the evidence. It tells nobody
  what it does: no chat gets a line of a signal, and what it confirmed is an open entry, which
  the list shows. The one `HEALTH_NOTICE` about a signal is `lostPill`, for a `health_signal` that could not be
  saved, in the chat whose model called it: nothing of it is on disk to list. `told` in a signal or a mark is what an Orca that posted such lines wrote:
  it still reads, and nothing writes or goes by it. Signals,
  entries and evidence are never inside a checkout (`insideCheckout` for what is under the home), and nothing of them goes to a repository
  or an issue tracker. `HEALTH_VERSION` is the records' one version: a file of another is
  neither read nor touched, only counted (`Unread`), and so is a record under any name but
  the one its id gives it. A mark's name has the version, since a live issue's id is the same
  in every one.
- What the doctor and health say is in `doctor-words.ts`, from facts that somebody else read: the
  finding and what to do first, the rest for whoever opens the row. Its rows are labelled `Health`:
  the doctor's lines are `HEALTH_NOTICE` entries (`say` in `doctor.ts`, `/orca init` too), its
  question a document with the source `health`, and its tool's row is health's. An
  `ORCA_NOTICE` and a document without a source do not say whose they are, so what a chat has
  from before keeps `Orca`, as the stale host's line does (`tellStaleHost`). A short answer to a
  command is no row. What the doctor asks (what it
  could not work out, or the setup and checks it proved and would install) is a record of the
  repository (`doctor-question.ts`) and an entry in the user's own chat, never in a hosted
  session's: `core/answers` shows it beside an objective's question (`ask`, `withdraw`; the one
  put last is before the user, and two at once are none), it is asked again from the record
  (`askDoctorAgain`), and `health_answer` passes a reply on under the rules of `obj_start`
  (`userBehind`, `userSaw` of that very id). An install takes the script and the checks from the
  record alone, so what is installed is what was shown, and refuses a proposal that is out of date
  (`proposalOutdated`). The record's id ends in a digest of what it shows and installs
  (`identified`), so one whose content is another is no question (`readDoctorQuestion`); it is
  written and withdrawn under its own lock, and each file is compared with what was shown right
  before it is written (`assertDestination`), from the one commit that was verified. A pass
  resolves the main branch to a commit once, as it begins (`Diagnosis.commit`): the paths are
  validated, the script and the checks proven and the proposal bound there (`proposedAgainst`,
  with the mode and type of each file it was made from), wherever the branch moves meanwhile.
  Its agent reads the branch's checkout, though, as its files lie there: where one the proposal
  was made from is not as that commit has it, the proposal names it in a line (`unlikeTested`,
  `unlikeSays`) and is refused for nothing of it. A reply whose run was stopped before it is used up
  leaves the question waiting, and one stopped later writes no further file (`signal`). This chat asks one question of the doctor's at most, the record's
  (`asksOnly`): whoever reads the record withdraws what the chat asked before when the record is
  gone, another or out of date. A refusal that a tool throws for the model has other words for the user's
  row (`refusals.ts`): add both.
- Health says what is wrong, and the doctor is how it is fixed. The list is `listHealth`
  (`health-view.ts`, pure) over the records and the live issues (`health-live.ts`): what is
  true of the repository now, such as no usable checks, is computed on each read and never
  stored. A new kind of issue is added there, with a `state` that changes whenever it does.
  What the user decided is a mark (`marks/<id>.json`): `decide`, `reopen`, and for a live
  issue only a dismissal, bound to the state it was made for. The time a mark or a merge carries is taken with the records' lock
  held, since a done is over once either is later. `health.ts` keeps the list the session shows (`healthBoard`, `followHealth`): it is
  read again when a stat says a record or one of the setup's files was written, and git is
  asked only for the latter, never on the tick, and again at the next read while a look at
  git has not come through whole (`owed`). The `h` mode and the `health` source of the
  notifications (`healthNotifications`: every open item, by whose it is (`whose`) and its cause, until
  it is open no more) read that and nothing else; whoever changes a record calls the `look`
  that `registerHealth` returns. A row is dismissed by the line `/health dismiss` and no other way.
- The doctor (`runDoctor`, a `DoctorRequest`) is the only thing that acts on a health item:
  every action is a verb of `/health`, and only the user's command starts one or, on their
  word, its tool; never a timer. `health_look` reads, in any turn, and says nothing in the
  chat (`silent`): its answer has every id (`lookList`) and one item as `lookItem` words it,
  and a name it does not find is no failed row. `health_fix` and `health_mark` run the verb's own code (`asTool` in
  `index.ts`, which answers with what the verb said: `heard`) only while `userBehind`, without
  asking again, and a fix from an objective's session is run by the hub. In the hub (`asHub`) it moves the user
  nowhere and makes no objective: for an entry that one fixes it hands the idea to the model,
  whose `hub_new` makes it (`handsOn`). None of them answers a question: what a fix
  proposes waits for the user's reply, which `health_answer` passes on. "Doctor" is a name of
  the code alone (the `doctor*.ts` files, `.orca/pi/doctor/`, the name its checks queue
  under): nothing a person or a model reads says it, the row of `/orca config` is `setup`,
  and `words.test.ts` reads `src/` for it and for the old names. A renamed tool keeps a
  renderer under its old name (`OLD_ANSWER_TOOL` in `renderers.ts`), so a chat from before
  still draws. `fixOf` (`doctor-fix.ts`) alone says which fix an
  item has; the fixes share the four steps it names and no engine. What it goes by never
  changes for an item (`mergeEntry` refuses a signal that names another fix), so what a
  screen showed is what a key runs: keep it so. A mark asks `live` first, so no command of a
  session that ended has the last word. Whatever the doctor shows or says goes through
  `visibleText`: a script to approve is drawn whole, control characters as their pictures,
  and never cleaned. What a validator wrote
  goes into an objective's idea as JSON after the line that calls it data, and never into a
  command line. An entry about Orca is in every repository's list, so nothing of one
  repository fixes or sets it up. An automatic `done` gives way to what the user decided
  meanwhile (`decide`'s `was`). In a room the bare command opens the view and only the marks
  pass (`objective-visits.ts`).
- The `h` mode (`src/modes/health/`) decides nothing and reads nothing: a key gives a
  `/health` line with the selected item's id to `mode.target`, and acts on no item but
  the one selected on screen; `s` gives `/health setup`, which is about none. It has no host on `globalThis`: it needs no `pi`. A record's
  text is a model's, so it is drawn through `plainText`. `itemKeys` (`panel.ts`) says which
  key does something for an item, for the list and its details alike, and `parts` what is
  said of one, of which the preview beside the list is the beginning: what names the record
  (id, dates, version, path) comes last. Whose an item is to fix has one set of words, `WHOSE`
  in `health-view.ts`, and an item has its own as `whose`: the list's column after the state,
  the preview, the details and the notification's title say it by that and by nothing else. A
  live issue is the project's. A signal has none, since nobody confirmed it: its `about` is only
  what the record needs, and is never shown as a fact; the list has a dash for it and the rest
  says `UNCONFIRMED`. The column is the first thing the list gives up, before the states'
  words: where the titles would keep fewer than `TITLE_KEEPS` columns, and on a narrow screen
  (under `BESIDE` columns) as soon as a title would be cut beside it; nor is it there where two
  titles would read alike for it. An item the user hid that still stops a build
  (`hiddenBlocker`) is said to do so wherever it shows: never count on `open` alone for
  whether nothing is wrong.
- `noteSetupFailure` (`health-provision.ts`) wraps every `provisionWorktree` of the
  workflow: a new caller goes through it too.
- An archive looks at the objective's checkout once, in `checkout` (`objective-archive.ts`), before
  the inspection reads its status and again right before anything is staged: registered here,
  this repository's from the inside, on the objective's branch, which is checked out nowhere
  else, unlocked, and with no work that one commit of everything would not keep. The removal is
  forced where there are submodules, and deletes their repositories under the worktree's own
  git directory: `unpushedSubmodules` (`core/worktree`) looks at each of those, checked out or
  not, and at every commit of theirs the objective's commits name, never at a reflog. Add a new
  condition there, never beside a single step.
- Delivery and surfaces live in `pull-request.ts`, `objective-archive.ts`, `objective-view.ts`,
  `status.ts`, `notice.ts` and `src/modes/obj/`. Repository setup lives in `doctor.ts` and
  `checks.ts`, the doctor's deep pass, which `/orca init` and a fix reach alike. Ambiguity resolves to the smaller scope in `agents/instructions.ts`.
- A pass first proves an installed script that is `drifted` or `unstamped` (`prove` in
  `deriveSetup`), and keeps one that works to the byte, only while there is neither a known problem
  nor an answer of the user's: then, as with a `current` one, the agent is free. The proof goes by
  the command its `verified:` line has, which is there as JSON to the byte (`recordedCheck`), and
  which is passed over where it is an installed final check, or else by the installed phase checks;
  never run a final check for it. A kept file is stamped again at the pass's one commit, under the
  owner lock, and the chat hears of it after: only one that is no link and that is its text to the
  byte (`holds`), since nobody approved a change of anything else. So `setup` is absent from a
  proposal that has checks alone, which is bound to what the kept script was made from too
  (`kept`), and nothing is asked where the checks come out the same in the same order and none that
  was proposed is left out (`checksKept`): they run one after the other, so another order is
  another list, and one that failed may have made what the next ones passed with. They are proven
  as a build runs them, the `phase` ones first (`prove`), and listed and installed as they were given.
- What is proven or shown is one read of each file, and what replaces a file looks once more
  whether it is still that (`assertStill`, `assertDestination`), as the last thing before the
  rename (`before`), with the temporary file written, every copy made and nothing awaited after.
  Checks go in only beside the script they were proven with, which is looked at then as well. A
  pass asks `live` before it begins and, after anything it awaited, before it writes a record, a
  file or a row. It takes away only the question that waited as it began. It owns the setup (`ownSetup`) before
  anything says that it began (`begun`), a reply it uses up included, and is refused in plain words where
  another one runs.
- `installed.ts` alone says what Orca put into `.orca/setup` and `.orca/checks.json`, in a record
  for each under `.orca/pi/doctor/`: `stamped`, the text that was tested and written last, and
  `proposed`, the one Orca proposed last, which a new stamp over a user's edit never moves. Beside
  them are the user's edits from before that proposal which it left as they were made (`lines`,
  `checks`), so that no install makes one forgotten: what a pass goes by is those and what differs
  from `proposed` (`readHandEdits`), and an install carries on all but what the user approved
  undoing (`linesCarried`, `checksCarried`). An edit of the script is by how many the user has more
  or fewer of a line (`by`), and nothing else: a line they moved is none, and one of two copies that
  is approved away leaves the other. The order of the checks, or of lines, is not carried.
  A record counts only while it belongs to the installed file, by the script's whole head or the
  checks' `provenance`, since an older Orca and the Claude plugin write these files too. Whatever
  is no sure match is unknown, never "no edits": `edited` of a status is then absent, `proposed`
  stays absent over a new stamp, and every surface says so. Every install and stamp goes through
  `recordInstalled`, which drops the record right before the file is replaced and writes it after,
  so a crash between the two leaves an unknown one. An install copies all that it replaces with
  another text before the first file is replaced (`keepReplaced`), and replaces nothing when that
  fails.
- `retireChecks` (`retired-checks.ts`) is the one writer of `.orca/checks.json` beside the doctor. It only takes
  entries off, as `isEnded` says, and under the doctor's rules: the owner lock (`ownSetup`), the copy
  (`keepReplaced`), the last look and `recordInstalled`. It leaves the provenance as it is, so that drift
  still shows, and takes the same ids out of the whole record, so that the removal is no edit of the
  user's and theirs still are. With the setup held it asks once more whether the trunk is where the work was
  found (`assertEnded`): a list made since may be of another. It never throws: an archive is done by then.
- What a proposal would undo of the user's edits is worked out by `undoneBy` (`doctor-edits.ts`,
  pure), from the files and never from what the agent says of it, and is the first thing in the
  document (`undoneSays`). It refuses nothing. The agent has the edits as `handEdits`.
- Markdown makes neither file out of date (`isMarkdown` of `core/provision`), in a directory
  neither, whose one digest leaves it out whether there is any or not (`directoryDigests`). A
  checks file from before has the digest of the whole listing, which is compared as well and says
  no more than that nothing moved. The header's lines and the fingerprint's algorithm are shared
  with the Claude plugin, so change neither: Markdown is left out of `derived-from` as it is
  written, and of an older header as it is read. `proposedAgainst` still counts every file,
  Markdown too.
- A check's `paths` are the doctor agent's finding, which the user reviews with the check
  (`renderChecks` says so): nothing proves them complete, and `verifySetup` knows nothing of
  them. They are only validated (`refusedPaths`: `pathsRefusal`, or `checkInputs` at the trunk),
  and what is refused goes back in the same repair rounds (`refusedPaths` beside
  `failingChecks`). `sortChecks` is the one gate: a proven check whose paths are refused is in
  `proven` without them and in `alwaysRun` with why, so no refused path reaches `installChecks`,
  and the approval says that the check always runs. The first entry of an id (`distinct`) is
  the one that is validated, run and proven.

## Words on screen

Every text a person reads keeps these rules: a notice, a row, a refusal, a status, a draft.
`tests/workflows/orca/words.test.ts` renders the main ones from a realistic state and fails on a
breach, and `tests/prompts.test.ts` on a question that takes the input.

1. The first line is the finding and what to do about it, never a version, a path or an id.
2. Plain words. No name of a state or an enum of the code, no `key=value`, no fingerprint, no
   `[rule]` tag. Commands are spelled as typed, each by its one full name: `/orca …`, `/obj …`, `/health …`,
   `/git worktree …`, `/git pr …`, `/git commit`.
3. A fact is said once per message. A list of more than three is a count with an example, and the
   whole list is in the opened text (`closed` beside `text`). Nothing is cut in the middle of a word
   (`atWords`, `wordsCapped` and, by a row's columns, `wordsWithin` of `core/layout`: add no
   other cut of prose).
4. A model's long text is never a headline: it goes under a line of ours, through `plainText`.
5. What is said to a model is never shown to the user as such. A failure has a text for each
   (`refusals.ts`, a tool's `details`).
6. Success is said only of what happened, and after it happened.
7. Orca never takes the input to ask. A command that says enough is done. Where something would
   be lost it refuses, says what, and prints the exact command that goes ahead (`--stop`,
   `--discard`, `--convert`, `now`). A real question (a plan, the doctor's, a pull request's
   draft) is an entry in the chat that an ordinary message answers. What the doctor's and a draft's
   lead to is done only for a message sent with that very question before the user; a plan is
   built whenever they order it. A list from `core/picker`
   that a typed command opens is the one exception (`/obj open`, `/obj archive --undo`,
   `/git worktree`).

## Rules

- Adding a core module, session module, workflow, or mode takes no edit to `package.json`,
  `tsconfig.json`, `biome.json`, `vitest.config.ts`, or any other module; one that seems to need it
  shows a bug in the configuration. A registering module is one import-and-call line in
  `src/index.ts` plus the matching line in `tests/index.test.ts`; a pure library touches neither.
- A store is never the sole home of a fact. Every session replacement — `/reload`, `/new`,
  `/resume`, `/fork`, a worktree switch — re-imports the extension and recreates every store at
  its initial value, so its owner fills it from git, a file, or pi's session (layer rule 5), never
  only at import scope. A store may instead hold a deliberately non-durable pointer to durable
  facts, which its owner resets in `session_start`, as Orca's loaded objective. Whoever changes
  what a read model mirrors calls its owner's refresh afterwards, in-process.
- Whatever Orca draws into a chat is a row of `core/notice` (`row.ts`), ` Label  m text · detail`:
  a label in a column of six, in its `RowSource`'s color and on no background, one cell for the
  mark, then the text and its details. No module lays out one of its own or draws a box: a tool of
  ours gets its renderers from `callRenderers` (`core/shell`), a notice or a document from
  `renderNotice` or `ChatRow`. A closed row is one line, whose last detail gives way first, whole,
  so put what matters most first; one marked `look` or `failed` wraps. A tool that simply worked
  has no mark. What a component drew it says by `drew` (`closed`, `apart`, `nothing`), which is all
  that decides whether two rows touch: `joinRows` (`core/chat`) in Pi's own chat, `rowsAt` of
  `core/subagents`' view in a room and in an agent's log. Pi tells no renderer of an entry its
  `outputPad`, so whoever draws a chat sets it first (`setRowPad`).
- What Pi draws itself and lets nobody give a renderer for is changed in `core/chat` and nowhere
  else. `dressPi` replaces the drawing of five of its components (the user's message, `!`, a skill
  block and the two summaries) on their prototypes, and `joinRows` that of the one container that
  is its chat. Pi's own drawing is kept on the prototype, so a reload replaces ours and never wraps
  it. Each goes only by a shape it knows, and leaves the drawing to Pi where it finds another or
  where ours throws. On a Pi upgrade, `tests/core/chat` says whether both still hold: it runs the
  installed Pi's components and its interactive mode.
- A reply's calls of one kind are one row in a chat: its shell commands (`Shell`), its reads of
  files (`Read`), the files it changes (`Write`, `core/files`), an objective's writes. `core/shell`
  has the one rule (`ReplyCalls`: a reply is what the model does between two messages put to it)
  and the one row (`callRenderers`), and whoever
  knows a conversation feeds it: `followCalls` for Pi's own chat, from the session's entries
  (`EntryFeed`, read anew only when the leaf moved, so a frame costs one comparison, and whole
  after `/tree` or a compaction), and `core/subagents`' view for a room, on each walk over its
  entries (`grouped` for a caller's tool). Neither keeps a fact: both are made again from the
  record. A row that draws nothing takes no space, since it draws itself
  (`renderShell: "self"`), and reads where it stands when it is drawn, since a later call changes
  an earlier row. Another extension may draw a tool, or some of its calls, so in Pi's chat a call
  is its reply's only while its own row is drawn by Orca (`ReplyCalls`, `byRow`): never go by the
  tool's name for that, or a failure is left to a row that is another extension's. Which rows are
  Orca's is asked anew when Pi makes its chat anew (`renew`). Where a call
  stands is one `state` (`CallState`), decided in `callRenderers` alone for Pi's chat, a room and a
  log: whatever draws a call of ours goes through it, and no renderer works it out from Pi's flags.
  `lost` is one whose session ended before its result, which is neither running nor failed nor
  done, and which no row may leave out: Pi's chat hears of it from the entries (`isLost`), a room
  and a log hand the call a `lostResult`. Pi's refusal of a call is known by its whole text and
  the tool it names (`refusalOf`), since a command prints what it likes. Only a chat groups: an agent's log keeps a row for each call. A call that
  streamed and was dropped by a retry draws nothing (`dropped`); only `tool_execution_start`
  says that a call was made. Pi's HTML export draws `bash` and `read` by itself, and asks an
  `obj_*` row's renderers with no sign that it is the export.
- Hidden thinking is the working line, never a row (`core/thinking`, and the working row of a
  room): whether it is hidden is the user's setting, read through `pi.getSettings()` (a room goes by
  what it was when its session began, and by its own `ctrl+t`) and never written, and while it is shown in the chat the working line stays Pi's own. An
  agent's log goes by its mode's `t` and has the thought on its last row while a reply streams.
- The command line (`core/modal/cmdline.ts`) opens with `/` and with nothing else: a command is
  typed as it is written, and every text of ours spells one with its `/`, those that only this
  line knows too (`/hub`, `/abort`, `/quit`). Its buffer never holds that first `/`: one typed or
  pasted at the start of the open line is the one that opened it. A name in its registry runs
  from there and is never sent to the model.
- A view is opened by its key in normal mode and in any other view, by a notification that the
  user opens, and by a command they typed bare, through `openMode` (`core/modal/room.ts`, the
  editor's host as for `quitPi`). The key in a view is one rule of the editor's (`switchView`),
  for every mode that draws a screen and has an entry key (`isView` in `registry.ts`): on
  whatever screen of a view, the `?` screen included, it leaves that view as `esc` does and
  enters the other at its first screen, by the room's rules as in normal mode. Nothing keeps
  where the user came from, so `esc` in a view never goes to another, and a view's own key does
  nothing there. So no screen of a mode declares or reads a view's entry key, and no key that
  every screen has is one (`home`, not `g`): the editor takes it first.
  `tests/modes/keys.test.ts` reads the sources for it. A mode that draws no screen (`i`, `d`)
  opens from normal mode only. It says whether it opened, and opens nothing without a terminal, over a question,
  or over a line half typed in the command or shell line. No tool calls it: an agent never
  opens a view. Every view has the command of its name: `/obj` and `/health` are the
  workflow's, whose bare form opens the view and says the status where there is no
  terminal, `/git` is `session/git`'s, and a view without verbs gets its command from
  `registerViewCommand` (`/agents`, `/notifications`); those three say that the view needs a
  terminal (`openView`). In a room a bare one
  is caught and opens the view there (`VIEWS` in `objective-visits.ts`): add a new view's
  command to that list.
- `/git` (`session/git`) is the one command over the worktrees, the branch's pull request and
  commits, since `session/github` imports `session/worktrees` and neither can own it. It is a
  group (`defineGroup` of `core/command`): its first word names a command with verbs of its
  own (`/git worktree switch`, `/git pr #12 show`, `/git commit`), and help, completion and
  the command line's highlighting (`VerbTable.under`) go one level down. The two session
  modules define their commands under the names `git worktree` and `git pr`, so a usage or an
  error spells the line as it is typed, and register none with Pi. There is no `/worktree`,
  `/pr`, `/commit` or short form, and nothing of ours merges a branch: that is git's, in a
  shell. In a room the second word decides (`REPOSITORY` in `objective-visits.ts`):
  `/git worktree` is refused, the rest runs in the objective. A prompt writes
  `/git worktree add` with its slash, since without it the words are git's own command.
- The git tools are an agent's way to `/git`, and exist only where Orca does more than git or
  `gh` in a shell: `git_pr` (`create`, `ready`, `refresh`), `git_pr_answer` (the reply to a draft) and
  `git_worktree` (`add`, `remove`, `init`). Each runs the verb's own code through `hearing`
  (`session/worktrees`), which keeps what the command says for the model's answer while the
  chat gets it as after the user's own line, so its row draws nothing (`gitToolPresentation`).
  `git_pr` and `git_worktree` act only while `userBehind` (a `refresh` only reads), without asking again, and return a
  refusal with a text for each reader rather than throw. `git_pr` is called only when the user
  asks for a pull request, never because work is finished: its description, `conversation.md`
  and `hub.md` say so, and nothing may word it as a way to finish. Its `create` only posts the
  draft, whose answer stays the user's (`userSaw` of that very draft, which a turn that made
  it never has). `git_worktree` is the hub's (`hubTools`), since a worktree is the
  repository's, and is there outside the layout too, for `init`. A tool's context cannot wait for
  idle or replace the session, so no tool runs a verb that does: the removal of the worktree the
  session is in is sent as the user's command at `agent_settled`, naming that very checkout (`--is`),
  and a message of theirs or an abort before that takes it back. No tool opens a view, switches,
  commits, lists or merges. `git_pr_answer` was `pr_open`: that name keeps its renderer
  (`OLD_PR_TOOL`), and `words.test.ts` reads `src/` for it.
- A paste is text, in every mode, and is never read as keys or run: `pasteOf` (`router.ts`) tells
  one by its marker, which Pi's terminal layer puts around every paste, whole, however many
  chunks it came in. A line mode types it as one line (`pastedLine`), normal mode opens insert
  for it, or the command line for one line that begins with `/` (`pasteInNormal`), and a mode
  that edits the draft hands it to the stock editor with its markers. A new mode that takes text
  takes a paste too.
- A screen that scrolls has a `scroll` (`Screen`), which gets the wheel and Pi's own keys for its
  chat. Without one those scroll the chat beneath, unseen: every screen of a mode has one. The
  keys are one set for every screen, in `core/modal/scroll.ts` (`home` and `end` for the ends,
  and `G`; never a letter that opens a view), and a list's cursor moves by `moveCursor` alone,
  which stops at the ends.
- The full-screen modes (`o`, `g`, `a`, `h`, `n`) have one look and one set of keys (`README.md`,
  A modal editor). A screen is boxes over a hint row, drawn with `core/layout` and nothing of
  its own: `listBox` (the `›`, the bar while the box has the focus, the asides on its last rows),
  `textBox` for what scrolls, `withPreview` for where a list and the preview of its selected row
  go, `screenOf` and `hintRow` for the last row, which keeps `esc` at every width. Nothing is
  drawn outside a box, a title is sentence case with its counts after ` · `, only the focused
  box has the mode's accent, and loading, empty, failed and gone are said in the box. A screen
  declares its keys once (`Screen.keys`, `core/modal/keys.ts`): `runKey` calls them,
  `screenHints` offers those that do something for the selected row (`on`), and `?` lists them
  all (`createScreenMode`), after the keys of every screen, the letters that open the views
  (`viewModes`) among them, with which Orca runs on its last row (`versionLine`) and nowhere
  else on a mode's screen. So a key is added there, never as a branch beside it, a hint
  never names a key the screen does not declare, and a key that is not offered does nothing
  (`runKey` skips it): one that only answers why it cannot act has no `hint` instead. A key
  acts only on what the last frame drew selected: a list returns it (`ListFrame.shown`), a
  screen keeps it beside its cursor, and drops it when its frame is on screen no more
  (`Screen.onCover`: another screen was put over it, the `?` screen included, or the one over it
  was just closed). And it does only what that frame offered: a screen gives `runKey` the stack's
  `offered`, so a key that became possible, or that would do another thing, since the frame
  waits for the next one. A title or an aside too long for its box is cut
  after a whole word by the box itself.
  `x` only takes a row off a list; what ends something is a capital. `esc` is one real step
  back, never a step that only clears a highlight.
- The `g` mode (`src/modes/git/`) reads through its host and decides nothing: a key gives a
  `/git worktree` or `/git pr` line. Its two lists each keep a cursor, and `panel.ts` returns what a
  frame drew them on (`OverviewFrame`), which is all a key acts on; a list that has no box on a
  small screen takes no key. `overviewKeys` declares the keys once, with the order the last
  row offers them in. A review (`renderReview`) is a `textBox` and scrolls: never leave a
  thread out for want of room. It is of the pull request it was opened for (`reviewing`), whatever
  the cursors come to be on, keeps what its own frames named, and `r` there asks GitHub for the
  threads again (`force`), since they change without a commit. A read that failed is said in the box, and the mode never
  closes by itself.
- The `a` mode (`src/modes/agents/`) only watches: it spawns and ends nothing. Its boxes are the
  roster and a pane per agent that is shown, and the keys work in one of them (`region`,
  `focus`): the roster's cursor, or that pane's transcript. The roster is there from
  `ROSTER_MIN_COLUMNS` columns, and whenever no agent has a pane; without it nothing keeps or
  moves a cursor for it. `space`, `x` and `enter` act on the agent the last frame drew with the
  keys, in a row or in a pane with room for more than its borders (`subject`). A pane draws its
  own box (`box` in `panel.ts`), since a transcript draws itself and its title gives up whole
  parts: everything else is `core/layout`'s.
- A mode's `note` (`modes/discuss`) goes under what is sent from it, and the chat shows a `~` in the
  cell of the mark instead (`sentFrom`). The input never holds one: put a
  sent message back only through `giveBack` or `setText`, which take it off.
- Nothing of ours takes the input to ask (Words on screen, rule 7). `pick`, `confirm` and `input`
  of `core/modal` are for the relay alone: a hub that shows what a hosted session's Pi asks
  (`objective-visits.ts`), with its `kind` and `objective`. `ctx.ui.select`, `confirm`, `input`
  and `editor` are called nowhere but in `core/modal`, that relay and the git mode's `+`;
  `tests/prompts.test.ts` reads the sources for both. They are the one
  place where the terminal and a client over RPC (`ctx.mode` is `rpc`) part: there the question
  goes out as Pi's own request, with a `core/questions` record right before it, and waits in the
  pick queue, so `pickPending` counts it. Nothing may be written between the two, and whatever ends
  a question but an answer tells the client it is withdrawn. The default is the same in both. A
  session that ended asks nothing more (`endQuestions`), and a command it cut short at a question
  ends quietly: register a command that asks through `runCommand`. Bump `QUESTION_VERSION` for an
  incompatible record. A question a tool asks takes the call's `signal`, which withdraws it. A
  command that opens a `picker` or a `menu` first asks `withoutTerminal`.
- `session/origin` alone answers whether the user is behind the current run: from a message of
  theirs until the reply that answers it, with which question before them they sent it
  (`userSaw`), which only a message they typed has, and in which words (`userOrder`), which a
  message from Discuss mode (`DISCUSS_NOTE`) has none of. Whatever only the user may start checks
  `userBehind()` where it starts. A command that sends a message for the user marks it with
  `fromUser`, which takes the line they typed. Every user message counts as theirs, over RPC too, so never send a notice of ours
  with `sendUserMessage`: it only relays a command line.
- Process state that must outlive the re-import is anchored on `globalThis` under a
  `Symbol.for("orca.pi/…")` key, and only these: the modal registry, the modal pick queue, the
  modal alias dispatchers (one per alias, each a callable carrying the alias's verb table), the
  editor factory the substrate found in the slot, the git and obj mode hosts,
  `core/subagents`'s live agents, `core/execution`'s owned process groups and whether the
  process quits, Orca's table of held objective leases, and its host of
  objective sessions with the drafts typed to them. None of them is the only home of a fact: each
  holds running children or handles whose record is on disk, questions that a session declines as it
  ends, or the current instance's `pi`, which each `session_start` replaces. Beside these,
  `core/chat` keeps Pi's own drawing on the prototypes it dresses, under such a key, and
  `core/modal/selection.ts` what Pi's screen selects with on its class.
- Quitting closes Pi at once and asks nothing (`core/execution/quit.ts`). Every way to quit from
  the input goes through the editor's `quit`, which is Pi's own exit: `ctx.shutdown()` waits for
  the turn. `beginQuit` is called there, with the turn's abort, which comes before any stop, and
  through `quitAtShutdown` by every `session_shutdown` handler that waits for something, since a
  signal or Pi's own `/quit` is heard of only then. An objective's session never quits by itself
  (`servesClient`): its hub ends it, by an ordinary stop when the user closes it, and when the
  hub quits it kills what is left of it at `QUIT_SESSION_MS`.
  Whoever runs something stops it in order from an `onQuit` listener, set at `session_start` and
  taken away at `session_shutdown`, and waits for that through `quitWait` only: no end of ours
  holds Pi longer than `QUIT_LIMIT_MS`, and none of an objective session longer than
  `QUIT_SESSION_MS`. Whatever spawns a detached child lists its group with `ownGroup` until its
  exit, no longer (the gate's `scopedExec`, `ownedExec` where no scope is at hand, the process
  host's real system, the provisioning envelope): what is still listed is killed with its
  descendants' groups by the quit's limits and at the exit. A child outside every scope is given to `ownChild`, and a
  command Pi runs for the user's `!` is noted with `ownCommand` (`core/shell`), by which a quit
  finds Pi's own child: return nothing from `user_bash`, which other extensions answer. A git
  command that is cancelled gets TERM before KILL (`GIT_TERM_MS`), since a killed git leaves its
  `index.lock`; no lock is ever removed by us. A quit by a key ends the
  process itself after `QUIT_EXIT_MS`, whatever tool still holds Pi's shutdown back, and a
  session that starts says that the process goes on (`quitOver`). Never list a group the code did not spawn itself, and never let a quit's speed write a
  record that a crash would not leave: what is cut off is the recovery's, which a test shows.
  Add no question before a quit, and no stop of another kind to these limits: `/obj stop`,
  `/obj close`, an archive and `/reload` keep their own. A test file ends many a Pi as a quit,
  so `tests/setup-hooks.ts` has the process quit no more after each test (`forgetQuit`).
- Every recording goes to the session's log root, a real directory beside Pi's own sessions,
  `<agent dir>/sessions/orca/<name>/<session-id>.jsonl`, and never into a worktree. The `orca`
  level keeps it out of Pi's `/resume`, which lists every directory right under `sessions`. The
  repository remembers `<name>`, what it is called and a short id, in
  `<git-common-dir>/orca/log-root`, so a move, a rename and `/git worktree init` keep the directory;
  what that file says is anyone's, and only a plain directory name is taken from it. Where a
  checkout could stage the file, git cannot locate every checkout, or there is no Git, nothing is
  written and the id is a hash of the path. `resolveLogRoot` (`core/subagents`) gets the agent
  directory as an input and returns nothing a worktree could stage: with the agent directory
  inside a checkout the log root is the repository's own place (`repositoryPlace`:
  `<git-common-dir>/orca/logs`, or `~/.orca/logs/<hash>/`). That place is also the key of what is
  kept under the home for a repository without the bare layout (`repositoryKey`, the health
  directory): never key such a thing by `logRoot()`. Nothing moves or reads recordings of another
  place. `session/agents` owns the log root: it resolves it
  in `session_start`, opens the session's own recording there, and hands both to every spawn through
  `spawnOptions(ctx)`. Whoever moves the Git common directory calls `refreshLogRoot` afterwards,
  for the repository's own place. A test's agent directory is its file's own (`tests/setup.ts`),
  removed after it, and `logRootOf` (`tests/log-root.ts`) says where a repository of a test
  records. A
  journal stores a session's id, never a path; readers resolve it under the log root, count a
  repeated reference once, and leave the session's own recording out of an objective's agents. A pi
  child loads no discovered extension, so it never opens a recording of its own. Without
  `core/skills` it is named the repository's `.claude/skills` one by one, each by its checked
  `SKILL.md` and never by a directory (`projectSkillPaths`), and never the user's: only a launch
  with `approve`, which the workflow's agents are and the commit and pull request drafters are
  not, and only where its tools can open one (`read` or `bash`).
- A harness is an adapter under `src/core/subagents/harness/`, registered in `registry.ts`:
  `pi` and `claude`. Every process of a launch, a version probe included, starts on the
  `ProcessHost` the runner hands the adapter, never through a spawn of the adapter's own; it
  starts the absolute executable `findOnPath` returned, the one it checked. An adapter emits
  only normalized events (`events.ts`), copying named fields, so no harness's price field
  reaches a recording. It never inspects a login, selects credentials, or falls back to
  another harness.
  A harness saves no session of its own: the recording is the one file of an agent, in the one
  directory for every harness. Tools that count tokens (ccusage) read it there, since the log root
  is under Pi's sessions: a child's reply has the fields they go by
  (`countable` in `recording.ts`), and one line before `session.end` what no reply reported. Orca
  computes no price, and a main session's recording is never countable, since Pi's file is.
- The Claude adapter (`claude.ts`, `claude-events.ts`, `claude-project.ts`) imports
  `@anthropic-ai/claude-agent-sdk` only by dynamic `import()`, so a `pi` row never loads it. It is a
  dependency, pinned to the version that matches the supported `claude`, with its required peers
  (`SDK_PEERS`) listed too, since Pi installs with `--omit=peer`, and never in `devDependencies` as
  well, since `--omit=dev` then drops it. The `overrides` (and `pnpm.overrides`) replace its
  per-platform packages, each a bundled `claude` of over 300 MB, with the empty
  `stubs/no-claude-binary`; the adapter always passes `pathToClaudeCodeExecutable`. On a pin bump,
  recheck the SDK's `optionalDependencies` against those overrides. `CLAUDE_VERSION_FLOOR` moves
  only when an option the adapter uses needs a newer `claude`. Tests drive it through an injected
  query (`createClaudeAdapter`'s `loadSdk`) and never start a real `claude`. Its stages load the
  repository's Claude setup and none of the user's, pass MCP servers only to stages with a shell or a
  tool that edits (`WRITING`), and get
  their project instructions from Orca (`readProjectInstructions`), which the runner reads once per
  launch and records on the first `session.input`. What a file imports with `@path` is given after
  it, by Claude Code's documented rules (`imports`), since its own loading is off; the text that names
  it stays as it is. A project file is read only through
  `projectFile`: a regular file that resolves inside the worktree. One that is only imported and is
  refused there is left out, and fails no launch. A launch without Read takes
  its prompts verbatim (`verbatimPrompts`), since an `@path` in one attaches that file whatever the
  grants are. Claude Code asks before any change under `.claude`, which no allow rule and no hook
  answers, so a launch with Edit or Write runs in the `default` mode with
  `answerPermission` as its `canUseTool`: yes to an edit of a file that `isSkillFile` finds in the
  worktree's `.claude/skills`, no at once to all else. A launch with Bash runs so too: a command that
  Claude Code asks about gets a yes only when nothing but its own mode is what asks (`unasked`), since a
  stage has its shell for its task. A rule or a hook of the project's, a reason that Claude Code
  does not name, and its own safety check of what a command removes or of the files it guards all
  stay a no, with Claude Code's reason in it, for the agent and the recording. On 2.1.358 that check is
  nearly all it asks about once Bash is pre-approved, so what decides is `decisionReasonType` as the
  SDK's types explain it, never the words of the reason. A launch that only reads stays in
  `dontAsk`. The SDK's warning about that callback is held back for the one
  call of `query` that gives it (`withoutShadowWarning`): patch no global for longer. Claude Code's
  own `attribution` is off, since a commit's trailers are the repository's to say. Never write or
  read workspace trust in `~/.claude.json`.
- `core/claude-provider` offers Claude Code as the model of Pi's own session. Pi owns the history and runs every tool: Claude Code gets no
  tool, setting or memory of its own, and a call waits in an in-process MCP server (`live.ts`) for
  Pi's result. The main conversation continues its one process only while Pi's history is exactly
  what that process holds (`continuation` in `stream.ts`) and is otherwise rebuilt from it
  (`history.ts`). Messages that it is told at once are kept apart (`follow`), since it takes them
  as one. An abort interrupts the running turn and keeps the process, whose one difference
  from Pi's history is then the cut answer; an interrupt that does not end the turn as
  `aborted_streaming` in time closes it. Any other request, told apart by its session id and cache
  retention, gets a process that ends with its answer. A rebuild resumes a private file that is
  deleted once read; never use the SDK's `sessionStore`, which copies the user's login to a
  temporary directory. Never put a proxy between `claude` and its API. Processes start through
  `core/subagents`' `prepareClaude`, `spawnClaude` and process host, and `session_shutdown` waits
  until all are gone. A pi child loads no extension and so lacks this provider: `resolveRow` runs a
  row that takes such a session's model on the `claude` harness instead, and keeps what the row says
  in `configured`, which is what rows inherit and edits are judged by.
- `session/web` gives the session's model the web, in every session that loads the extension:
  `web_research` runs `agents/web-research.ts` on the `claude` harness, the one with web tools,
  with `web` and no grant, in an empty temporary directory outside every checkout, which goes
  with the answer. So the agent loads nothing of the repository and can reach nothing but the
  web: give it no tool, no directory and no instructions that end that. Its model is the
  definition's, no row. The call holds its turn, its agent stopped after `TIME_LIMIT_MS`, and
  returns the answer alone, bounded and marked as data. Nothing is checked before the launch, a
  login least of all: the failure is the harness's, with what Claude Code needs. The agent is the
  session's (`unowned`), whatever scope its turn began in, and in no objective's journal, so a
  room's agents do not list it; its rows draw there (`objectiveRenderers()`).
- `session/spawn` gives the session's model agents for any task, on a model the user can name,
  in every session that loads the extension: `spawn_agent` runs `agents/spawned.ts` with every
  tool there is, the web too, and a call only narrows that (`granted`). What the agent may do is
  its prompt's to say (its task and nothing beside it, nobody's uncommitted work, no commit or
  push unless told); never pass `approve`, since trust is the user's stored decision and no tool
  call's. On pi, which has no web tool, it loads `spawn/child.ts` (`SpawnOptions.extension`), the
  one extension that gives a subagent anything of Orca's: `web_research`, granted only where `claude` is
  signed in, and the skills of a trusted project. Nothing else of Orca's goes in there,
  `spawn_agent` least of all.
  The call returns once the agent is on its way, unless `wait` holds the turn, and what came of
  it is a message that begins a turn (`Background`), through `HeldResults` (`session/agents`), as
  what an objective ran beside the conversation is. An answer is owed until its message is in the
  conversation (`message_start`): one sent that the user took back with their queue is sent
  again, and what the session's end leaves is an entry of the session's file, which the next
  start tells. Nothing is ever cut without a file that has all of it (`bounded`), and what an
  agent had said before it failed or was stopped is told too. The session's end stops them all;
  `/new`, `/resume` and a fork are refused while `spawnedWork` has any.
  Nothing begins a turn between the user's enter and their run, in which Pi calls itself idle:
  `onItsWay` (`core/answers`) says so, and whatever sends a message that begins a turn by itself
  asks it, as `HeldResults` does. It says so for a minute at most, since nobody tells when a
  message was taken without a run: one that Pi still prepares by then can be refused.
  `worktree: true` makes a scratch checkout (`spawn/worktree.ts`) that is removed only when every
  file in it is as the setup left it, whatever git says of it (`filesOf`): a commit, any other
  file, a process, or a doubt keeps it, and so does what is in one that was not made whole
  (`HalfMade`). The agent works in the session's own directory otherwise, and
  no snapshot is made of what is uncommitted there.
  What an agent starts is the session's to end: every shell of one writes its pid down
  (`agentShells` in `core/execution`; on pi through the extension `harness/pi-shells.ts`, on
  Claude Code through `CLAUDE_ENV_FILE`), and each leads a group, by which what it left is found
  once it is gone. The runner does that for every launch with a shell, a stage's as any other, and
  ends it all with the launch. Only `spawn_agent` hands in a list of its own
  (`SpawnOptions.shells`), since what an agent that answered left running may go on until the quit.
  Never look for it by the directory it runs in, which is the user's.
  It spawns `exact` (`SpawnOptions`), which no other spawn does, and `harness/exact.ts` has its one rule: an
  exact launch runs the model it was asked for or fails. So an adapter starts none that it
  cannot pin (no model; on pi, no `provider`, with which pi looks the whole name up there
  alone) and holds every reply of the main conversation to the model (`sameModel`), stopping
  the run without an answer at another: add no second comparison, and widen that one only for
  what a provider reports of the very model asked for. A date that was asked for is part of
  the name. The rule reaches as far as the harness reports who answered: pi does not for every
  provider client (the OpenAI Responses ones), which the README says and nothing works around.
  On `claude` an answer also needs a reply of its turn that the model was seen to write. An
  exact launch without a shell and without a tool that edits (`bare`) changes nothing, so nothing
  of the project's runs for it: on pi it starts `--offline --no-skills`, so that pi installs no package the
  project names, and on `claude` it has its grants and nothing beside them, no `Skill` and no
  `Yield`, and none of the project's hooks (`disableAllHooks`), while the project's settings still
  load for their deny rules. One that writes has what any stage that writes has. What a call names is judged by what
  `session/agents` offers, and the rest is the default row's (`chosen` in `choice.ts`, the one
  place for it, for every tool that takes a model): what is not offered is refused with some that are, a model nobody named
  included, which is taken as the whole name it is and never looked up by its id, and none is
  ever run in the place of the one that was named, nor on a harness that does not offer it. So
  a name that begins with a provider of pi's is never a gateway's id, and a call takes no
  harness or model that only stands in for a stored one that is offered no more (`defaultRow`'s
  `ignored`). A thinking level is judged by the model on pi, by the one list that the refusal
  names too, and the one that runs is resolved there, never left to the spawn. The schema says
  only the shapes, since what Pi says of a breach names one choice and repeats the arguments:
  the call refuses by itself (`Refusal`, whose `finding` is the row's line, with what the call
  named on one line: `quoted`), and returns an error with `failed` in its `details` rather
  than throw. The row says what really runs from those details (`runsOn`), never from the
  arguments. Of a call that gave no answer it is `asked`, the model asked for, since nothing
  says that it ran, and the opened row adds `more`, what the harness said, never the text
  for the model. On a rejected reply pi's normalized message names the model that answered.
- A tool that runs an agent for the session's model, as `web_research` and `spawn_agent` do, takes its call from `agentCalls` (`call.ts` of `session/agents`) before it
  awaits anything, runs its setup through `during` and its agent through `run`, and wires
  `endCallsWithSession`: so the call's signal, its time limit, the session's end and a quit
  each end it wherever it is, and no agent is launched after. One whose turn goes on without it
  is `detach`ed from the turn's signal. An agent that failed as it was
  stopped is the runner's word that it may still run: `run` returns that, never the
  cancellation. It is `unowned`, in no journal,
  and its row (`agentRow`) draws in a room (`objectiveRenderers()`). The row is titled by the
  call's `title` (`titleParameter`), which the model gives for the user alone: the agent is never
  handed it, and a call without one, as an older chat has, is titled by its task's first words.
- `session/version` alone says which Orca runs (`runningVersion`): the commit of the checkout the
  code was loaded from, read once per load of the extension and never again, since an update
  changes no code that runs. It is the session's status under `VERSION_STATUS`, which a hub hears
  from a hosted session like any other. The footer draws none of its own session: only in a room,
  that of the room's session when it is another than the hub's. Ask `session/version` for whatever
  else compares two Orcas.
- The footer (`core/footer`) is one row: the project (`projectName`: the repository's name, read
  from `.git` once per directory, never the path and never by a git call), the branch, the
  statuses, and at the right end the context share, the model and the thinking level. In a room
  all of it is the room's, the right end what its session runs (`Room.runs`, drawn by the same
  `runs` as the hub's own, left out until known): never the hub's, and nowhere else on screen. It
  shows no session name, no tokens and no cost. A status is plain text under a key, also for a client over
  RPC, and the footer knows nothing of what one is about: its color and what it may say instead on
  a narrow row are its extension's to register (`setStatusColor`, `setStatusShorter`), and one that
  has less to say gives way before anything else is cut.
- What comes up by itself and is the user's to look at is a notification, never a line in a
  chat: `core/notifications` is the one list of them, the one status in the footer
  (`NOTIFICATIONS_STATUS`) and what the `n` mode draws. Whoever knows of such a thing registers
  a source in `session_start` and takes it away in `session_shutdown` (`registerSource`: `list`
  says what is true now, `follow` when that may be another thing, and each item how it is
  opened and, where the user may, dismissed), so a new source takes no edit in the list, the
  footer or the mode.
  The objectives are a source (`objective-visits.ts`).
  Health is one (`health.ts`).
  So are the failed agents of the session that no workflow owns and no command reports
  (`session/agents`: its transcript on screen in `a` is `seeLiveAgent`, which leaves the row,
  and only a dismissal is `acknowledgeLiveAgent`; both are the live registry's, so a reload
  keeps them), in a terminal. A session that is read over RPC, as an objective's is by its hub, has no list: its
  chat says it (`watchFailures`), so `AGENTS_NOTICE` keeps its renderer, in a room too.
  The list stores nothing: an item is there until its source says it no more, and seeing one
  ends none. Whether the user has seen it is the source's to say too (`Notification.seen`), from
  where its facts are, as what a reload must bring back; the list knows nothing of what a row
  is about and only orders, counts and draws by it. A seen item is still listed and counted,
  dim, under all that is unseen, and calls no more: the title's count of what needs the user
  and the footer's colour leave it out. What waits for an answer is never seen. It is asked of the sources once
  per change one of them announced (`notifications()`), never on a timer and never with a git
  call: a source says so when its part may be another, never per frame or per streamed update
  (one that hears more often than its list changes compares what it would list), and the footer
  is set no status that is the one it has. The `n` mode has them asked as it is
  entered (`refreshNotifications`), for what changed without a word, as records another Pi
  wrote; add no watcher for that. An id may be of two things over time, and the item says which
  (`revision`): `x` acts only on the one a frame drew, and `dismiss` takes away no more than
  that one covers. `enter` goes by the id, since opening shows all there is. `list.ts` is the pure part: the order (what is unseen first, each the newest first), the footer's choice (`footerStatus`:
  of what is unseen the newest of what needs the user, else of what failed, else of the rest,
  coloured only for the first two; of what is seen only when nothing else is there, and dim) and the ages. A line in a chat is for an answer to what the user just asked,
  for an objective's own chat, and for the stale host (`tellStaleHost`).
- The `n` mode (`src/modes/notifications/`) decides nothing: `enter` calls the selected item's
  `open` and `x` its `dismiss`, on the row a frame drew the cursor on and no other. An item
  that cannot be dismissed says why (`stays`), and one opens in another mode with itself
  selected through `selectIn`, which that mode takes once as it is entered (`takeSelection`).
  A title or a reason is a model's or a file's, so it is drawn through `plainText`, and cut
  between two words (`wordsWithin`). Its keys are `listKeys` (`panel.ts`): `x` is hinted only
  for an item with a `dismiss`, and what a key came to is the `note`, the box's last row. A mode
  whose name is wider than the mode's box (`MODE_LABEL_WIDTH`) has a `label`, as this one.
- Never add `src`, one under it, or any other directory to `pi.extensions`, and never point
  `.pi/extensions` at them: Pi would load each `index.ts` there as an extension of its own,
  re-seeding the modal registry or registering a second `g`, `a`, `h` or `n` mode.
- `.pi/extensions` is a committed relative symlink to `..` used for dogfooding: Pi finds the root
  `package.json` through it and loads `src/index.ts` as exactly one extension. Never add real files
  under `.pi/`, which every tool config excludes so that no file is seen twice.
- Demo scripts pass `--no-extensions` so a demo runs against exactly the harness, plus each
  registering module or mode it needs with a further `-e src/<layer>/<name>/index.ts`. A mode needs
  the modal substrate too, loaded last with `-e src/core/modal/index.ts`.
