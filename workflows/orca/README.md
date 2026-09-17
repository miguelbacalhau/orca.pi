# Orca workflow

The application workflow lives in `workflows/orca/` and composes the reusable
`core/*/api.ts` primitives. Its eight agent definitions live independently in
`agents/`, one per file. `stage-runner.ts` selects those definitions and adapts
them to the workflow contracts; other callers can import the same definitions
and call `spawnAgent()` directly.

`/orca:new <description>` starts fresh research and an interview in the main
conversation. A nonempty description is required, and repeated descriptions create
independent preparations. Research uses an isolated recorded repository commit;
failure is disclosed and the interview can continue from intent. Preparations are
internal recovery state, with identities separate from eventual runs. They never
appear as discoverable briefs or runs.

`/orca:list` opens the core picker over this shared repository's non-archived runs,
including running, completed, blocked and interrupted outcomes across worktrees.
Attention comes first, then recent activity with stable ID ordering for ties.
Duplicate titles include short IDs. Escape changes nothing. Selection switches the
Pi session to the run's recorded base worktree, carrying saved conversation history
and persisting the selection in the replacement session. This is the shared workspace
used for specification and planning; individual agents have separate worktrees. A
cancelled switch preserves the previous selection. Missing or changed recorded
worktrees are reported; startup failures that have no worktree yet remain selectable
in the current session for recovery. The brief, progress, outcome and escalation
context load without starting a model turn or authorizing continuation. A worktree
switch follows the normal session replacement lifecycle, cancelling and draining work
owned by the outgoing session. Different sessions can select
different runs; selection is not execution ownership. The footer shows the active
run and status plus other owned work. Selection and preparation are restored from
the session branch at session start, revalidated against repository records.
Missing, archived or different-repository selections cannot receive actions.

`/orca:retry` opens a correction field for the active run's specification or planning
escalation, including eligible older specification-blocked runs. The saved problem
and affected requirements stay visible above the input; Up/Down and Page Up/Page Down
scroll longer findings. There is no extra Resolve/Pause choice on retry. Submitting
binds the correction to the saved request and authorizes one new revision; Escape or
an empty answer keeps it pending. Checks, review and limits still apply.
General retry of terminal implementation, integration or verification failures is
unsupported. Select another run with `/orca:list` first when needed. Status,
cancellation and continuation of drained interruptions remain available through the
conversation and `orca_run` with the exact active run ID.

`/orca:archive` confirms archival and verifies drain and ownership under the same
lock used by controller startup. It clears selection but retains reports, journals,
briefs and worktrees. Archive metadata is mutable and separate from the frozen
manifest; absent metadata means unarchived. Completion never auto-archives. There
is no restore interface in this release.

The typed tools are `orca_context`, `orca_research`, `orca_save_preparation`,
`orca_launch`, and `orca_run`. Preparation tools require the current preparation's
explicit ID; run actions require the active run's explicit ID. Beginning preparation
keeps the selected run and its execution intact. Research output and meaningful
interview revisions are saved for restoration. Context messages and tool results
render compact summaries while retaining full structured data for the main agent.

Finishing the interview establishes the exact brief revision, base, models/thinking,
reviewer, checks, environment policy and limits. One extension-owned launch approval
binds them all. Declining keeps the preparation unfinished and creates no brief or
run. Approval writes an immutable `preparations/<id>/launch.json` transaction before
publishing the approved brief and linked run, then activates it and starts execution.
After the base worktree checkpoint is written, launch waits for the conversation turn
to finish, drains its initial owner, and switches the session into that worktree.
The replacement session continues the same approved run and workflow lineage before
starting child agents. This immediate handoff uses a one-use, session-bound capability
held only in the live process; session restoration and repeated tool delivery never
recreate it. A cancelled or failed switch leaves the saved run drained for explicit
continuation. Other session replacements retain the normal cancellation behavior.
Discovery reconciles interrupted publication from this commit record; repeated tool
delivery returns the same run without restarting it. A run whose controller startup
fails remains discoverable for status and explicit continuation. An interruption
before the transaction commits may leave a lock requiring manual recovery; no
approval is inferred from an unfinished dialog.

The module requires the supported shared bare layout. Data lives under
`<parent-of-canonical-git-common-dir>/.orca/pi/`, never under `.pi`. Existing brief/run
paths, IDs, `feature/<slug>` branches, workflow names and checkpoint keys are retained.
Old drafts and queued briefs remain on disk but do not appear in the picker or new
interview flow. No old journals are rewritten or imported. The old `/feature` command
and `feature_*` tools are replaced by the Orca commands and tools above.

## Execution contract

The manifest and full brief reservation are immutable snapshots. The reservation
is durable before run allocation, so interrupted setup rediscoveries identify the
same run. Workflow allocation and lineage are linked before workflow ownership or
effects. Workflow journals own step attempts; Orca events own business transitions;
integration receipts own publication. JSON contracts/results are authoritative;
Markdown is generated. Editing Markdown does not amend an approved contract.

Each stage runs a fresh Pi child. Research, spec, planning, reconciliation, review
and verification allow only built-in read/grep/find/ls tools. Implementation/repair
add bash/edit/write. Extension discovery is disabled and the approved snapshot is
trusted for that child. These tool restrictions are not an operating-system sandbox.
Models are pinned to exact provider/model IDs; startup probes check each distinct
model/thinking selection. An unavailable reviewer never falls back to another model.

Validation rejects missing mappings, unknown IDs, cycles, unsafe paths and overlapping
file ownership. Work items use stable IDs W1, W2, and so on to avoid collisions with
controller step names. Ownership uses exact relative file names, not directories or globs;
combine inseparable shared-file changes before freezing the graph. A fresh semantic
audit must preserve every approved requirement and the ability to pass project checks
after each integration. Specification validation/review findings pause for human
resolution before implementation. All items are planned before implementation, with
one automatic plan revision; unresolved planning findings then pause for human resolution.

The completion-driven scheduler admits dependents only after prerequisite publication
receipts. Each item uses its own branch/worktree, revalidates its plan against its
actual prerequisite tip, implements, runs acceptance checks, and receives a fresh
review. At most two repair/re-review rounds are permitted. All findings need
dispositions; critical/high findings must be fixed. Code stages only validated owned
paths and commits the exact reviewed tree. Git's resulting commit, parent, index and
working files are checked, including changes made by commit hooks.

Publication is serialized per run through `integrate()`. Each operation has an
immutable source, persisted check identities, conditional ref update, and authoritative
receipt. Conflicts retain their original candidate. A separate repair worktree uses
the spec and plans, then goes through review/check/commit and a new operation.
Publication attempts and stage attempts are persisted and never reset by resume.
Item cleanup follows delivery evidence and cannot revoke success.

Final acceptance runs after dispatch drains. Coverage and branch verification are
separate results: passing checks cannot make omitted or undelivered requirements
complete. Final fixes use an owned repair branch and the same review/publication path,
followed by verification of the new immutable tip. `report.json` is durable;
`orca_run` with action `status` can regenerate `report.md`. Failed/uncertain work remains discoverable.

## Project prerequisites and access

Launch requires explicit integration check commands (executable, argument array,
unique ID and timeout), optional final checks, and explicit repeatable setup/cleanup commands.
Dependency installation and generated outputs must be compatible with verification:
checks and their setup/cleanup must return the candidate to exactly its initial state.
Prefer external dependency/output directories. An ignored directory may be permitted
by project policy; changes to tracked files, Git state or visible untracked files fail
verification. No credential-copy helper is supplied. Use the host's configured auth;
keep credentials outside commits and artifacts. Owned children must not daemonize or
escape their process group.

Orca's worktree-add and switch operations respect shared target reservations.
`feature/<slug>` stays unoccupied during execution. The launch dialog establishes the
additional caller contract: **do not externally check out or register this target in
a Git worktree until the run has drained**. Git ref writers are handled with CAS;
Orca locks cannot fence arbitrary external checkout clients. Occupied targets stop
publication. User worktrees, their indexes, working files and active session stay put.
After successful completion the message offers `/worktree add feature/<slug>`; merging into
the base and opening a pull request remain separate user actions.

## Cancellation and recovery

Specification and planning blockers open a scrollable **Resolve / Pause** dialog,
including in `straight-through` mode. Resolve collects the user's correction while
keeping the problem description in the input prompt. Paused-run messages and the
main conversation also explain the pending problem before asking for action.
The correction authorizes one new revision with the pinned models and per-stage
attempt limits.
The revised spec or plans must pass validation and independent review. Each additional
failed revision asks again; an answer never waives a requirement or a failing check.
Planning resolutions preserve the frozen spec. Changes to the approved scope or
execution settings require a new preparation and launch approval.

Pause, an empty response, or a session without interactive UI leaves the run
`awaiting-resolution`, drains owned processes, and releases ownership. The controller
does not create a terminal blocked report for this state. The injected snapshot and
`orca_run` status expose the pending findings. Use `/orca:retry` to reopen the active run's resolution request after drain. While
the original session has the dialog open, it retains ownership and handles cancellation.

`resolutions/<id>.json` preserves the request and its exact context; the `.md` file
contains the readable problem and affected requirements without the full JSON;
`<id>.response.json` binds the human answer to the request digest. Workflow checkpoints
reuse recorded answers on resume, including an interruption after saving an answer
but before acknowledging its checkpoint. `spec.md` is the single current specification,
updated in place as corrections are generated and labeled as a draft until validation
and review pass. `spec.json` stores the validated contract. Existing stage outputs in
`verification/` retain the immutable data needed to reconcile checkpoints; no separate
directory of specification candidates is created. Markdown edits do not change workflow
inputs: provide corrections through the resolution or specification feedback dialog.
The same continuation tool also recovers an older terminal specification-blocked run,
provided it has a saved rejected candidate and no frozen execution graph or implementation.
It archives the old report under `reports/`, records the reopening, and reuses the
original manifest, model attempts, and workflow lineage. The rejected candidate is
replayed into the resolution checkpoint before any new model revision. The root
report remains the previous outcome until a new terminal report replaces it.
Resume does not reopen successful or partially implemented terminal runs.

This is an in-process controller, not a detached service. Session switching, forking,
reload/shutdown cancel and drain owned work. An abrupt host exit can leave evidence
requiring manual recovery. There is no promise of execution across session replacement.

Cross-session cancellation writes a unique request bound to the execution owner token.
The owner polls during long stages and the spec checkpoint, records acknowledgment,
then cancels. `cancelling` and `drained` are distinct events. Old requests do not affect
a new owner. Requesting sessions never acquire/remove ownership or signal a recorded
PID. No acknowledgment means cancellation has not been established.

Normal drained interruptions and pending resolutions continue through the main conversation, using the original
manifest, workflow lineage, completed checkpoints and attempt counts. Specification,
approval, implementation, repair and commit checkpoints are reconciled. Missing or
changed worktrees, changed reviewed content, unresolved integration preparation,
corrupt/truncated journals, incompatible record versions, or surviving process groups
stop automatic recovery. Other completed blocked runs remain terminal; this release
does not provide a general retry/follow-up workflow or silently change its execution contract.

For manual recovery:

1. Preserve the run directory, shared `orca-checkouts` target reservation, workflow
   lineage `owner`, `orca-integration` operation locks, and all retained worktrees.
2. Inspect owner journals and their child registration evidence. Establish that the
   host controller and **all** its child process groups have stopped. PID absence,
   age, a missing report or an apparent finished parent are insufficient evidence.
3. Inspect recorded intents against refs, commit trees and integration receipts.
   Resolve dirty or interrupted candidates explicitly; do not force-remove them,
   reuse previous verification for changed content, or stage leftovers into a salvage
   commit. Retain the evidence needed to explain any operator action.
4. Only after proving quiescence may an operator remove the corresponding ownership
   directories, select the run with `/orca:list`, and ask to continue. The extension never steals stale locks.
   If a checkpoint cannot reconcile, preserve the run and start a separately approved
   run instead of modifying its frozen inputs or resetting its attempt counters.

`VERSION` versions the persisted contracts and prompts together. Bump it for
incompatible orchestration/prompt changes. Older incompatible manifests fail schema
validation before execution; no legacy-journal import or implicit migration is supplied.

## Validation and first-release differences

Automated tests under `tests/workflows/orca` use deterministic agents and real temporary
bare repositories. They exercise shared discovery, approval revisions, exclusive
reservations, corrupt records, graph validation, independent progress, review failures,
whole-feature repairs, cancellation during spec/checkpoint/repair, and pinned resumption.
Existing execution/scheduler/integration suites cover process drain, candidate/ref
races, conflict evidence, immutable checks and authoritative receipt reconciliation.

For paid interactive acceptance, use a disposable bare repository with a small project:
start `/orca:new <two-file idea>`, research and interview, choose `review-once`,
approve launch, approve the spec, observe two independent item agents, and inspect the
verified deliverable/report. Select it with `/orca:list` in another session and verify
that selection alone does not execute. Pause a spec or planning escalation, then
resolve it with `/orca:retry`; archive only after drain. Repeat with cancellation during implementation, wait for
drain, resume from another session and confirm prior attempts and receipts remain.
Also exit the host abruptly and confirm recovery refuses to steal unresolved locks.
This exercise requires configured models/auth and explicit authorization to run a
run; installing this implementation does not launch one.

Launch, archival, and specification approval use a scrollable document overlay. Use
Up/Down or j/k to scroll, Page Up/Page Down to page, and Home/End to jump. Tab or
Left/Right switches between Approve and Decline; Enter confirms the highlighted
choice. Decline is selected initially. Escape declines, and a declined specification
offers a feedback prompt. The decision controls remain visible as the terminal resizes.

Differences from the original Orca flow follow the plan: static graph with an all-item
planning barrier; no automatic scope cuts, dependency amendments, general finished-run retries,
codebase-map/decision caches, knowledge promotion, external editor review, automatic
landing, PR creation, legacy journal import or hard token budget. Usage is reported as
unavailable. Stage/tool restrictions, Pi-native model/auth probing and typed durable
records replace Claude Workflow/task/shell relay and Codex MCP dependencies.
