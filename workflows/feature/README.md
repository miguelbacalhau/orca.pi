# Feature workflow

The application workflow lives in `workflows/feature/` and composes the reusable
`core/*/api.ts` primitives. Its eight agent definitions live independently in
`agents/`, one per file. `stage-runner.ts` selects those definitions and adapts
them to the workflow contracts; other callers can import the same definitions
and call `spawnAgent()` directly.

`/feature [idea]` enters the packaged `feature` skill through Pi's supported skill
command expansion. The main conversation conducts the interview. Typed tools save
durable drafts and present extension-owned approval dialogs. `/feature briefs`
discovers queued briefs and drafts; an explicit new idea never selects existing work.
`/feature status [run]`, `/feature resume [run]`, and `/feature cancel [run]` inspect
and control execution from any worktree of the same repository.

The module requires the repository's supported shared bare layout. Data lives under
`<parent-of-canonical-git-common-dir>/.orca/pi/`. No feature artifacts are written
under `.pi`. This namespace deliberately excludes legacy Orca journals. Drafts are
versioned JSON with generated Markdown. Approvals bind content, research identity and
revision. Queue approval never starts execution. Run-now's single dialog additionally
binds base commit, models/thinking, reviewer, checks, environment policy and limits.

## Execution contract

The manifest and full brief reservation are immutable snapshots. The reservation
is durable before run allocation, so interrupted setup rediscoveries identify the
same run. Workflow allocation and lineage are linked before workflow ownership or
effects. Workflow journals own step attempts; feature events own business transitions;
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
after each integration. All items are planned before implementation, with one plan
revision round. Item-local planning failures block those items and their descendants;
global contract reconciliation failures prevent implementation.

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
`/feature status` can regenerate `report.md`. Failed/uncertain work remains discoverable.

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
After drain the completion message offers `/worktree add feature/<slug>`; merging into
the base and opening a pull request remain separate user actions.

## Cancellation and recovery

This is an in-process controller, not a detached service. Session switching, forking,
reload/shutdown cancel and drain owned work. An abrupt host exit can leave evidence
requiring manual recovery. There is no promise of execution across session replacement.

Cross-session cancellation writes a unique request bound to the execution owner token.
The owner polls during long stages and the spec checkpoint, records acknowledgment,
then cancels. `cancelling` and `drained` are distinct events. Old requests do not affect
a new owner. Requesting sessions never acquire/remove ownership or signal a recorded
PID. No acknowledgment means cancellation has not been established.

Normal drained interruptions resume with `/feature resume <run>`, using the original
manifest, workflow lineage, completed checkpoints and attempt counts. Specification,
approval, implementation, repair and commit checkpoints are reconciled. Missing or
changed worktrees, changed reviewed content, unresolved integration preparation,
corrupt/truncated journals, incompatible record versions, or surviving process groups
stop automatic recovery. A completed blocked run is terminal; this release does not
provide a retry/follow-up workflow or silently change its execution contract.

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
   directories and retry `/feature resume`. The extension never steals stale locks.
   If a checkpoint cannot reconcile, preserve the run and start a separately approved
   brief instead of modifying its frozen inputs or resetting its attempt counters.

`VERSION` versions the persisted contracts and prompts together. Bump it for
incompatible orchestration/prompt changes. Older incompatible manifests fail schema
validation before execution; no legacy-journal import or implicit migration is supplied.

## Validation and first-release differences

Automated tests under `tests/workflows/feature` use deterministic agents and real temporary
bare repositories. They exercise shared discovery, approval revisions, exclusive
reservations, corrupt records, graph validation, independent progress, review failures,
whole-feature repairs, cancellation during spec/checkpoint/repair, and pinned resumption.
Existing execution/scheduler/integration suites cover process drain, candidate/ref
races, conflict evidence, immutable checks and authoritative receipt reconciliation.

For paid interactive acceptance, use a disposable bare repository with a small project:
start a two-file feature, interview, queue, select it in another worktree, choose
`review-once`, approve the spec, observe two independent item agents, and inspect the
verified deliverable/report. Repeat with cancellation during implementation, wait for
drain, resume from another session and confirm prior attempts and receipts remain.
Also exit the host abruptly and confirm recovery refuses to steal unresolved locks.
This exercise requires configured models/auth and explicit authorization to run a
feature; installing this implementation does not launch one.

Brief, launch, and specification approval use a scrollable document overlay. Use
Up/Down or j/k to scroll, Page Up/Page Down to page, and Home/End to jump. Tab or
Left/Right switches between Approve and Decline; Enter confirms the highlighted
choice. Decline is selected initially. Escape declines, and a declined specification
offers a feedback prompt. The decision controls remain visible as the terminal resizes.

Differences from the original Orca flow follow the plan: static graph with an all-item
planning barrier; no automatic scope cuts, dependency amendments, finished-run retries,
codebase-map/decision caches, knowledge promotion, external editor review, automatic
landing, PR creation, legacy journal import or hard token budget. Usage is reported as
unavailable. Stage/tool restrictions, Pi-native model/auth probing and typed durable
records replace Claude Workflow/task/shell relay and Codex MCP dependencies.
