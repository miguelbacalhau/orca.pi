---
name: feature
description: Research and interview a feature idea, save an approved brief for later, or launch the orca.pi feature controller after human approval.
---

Use the `feature_*` tools supplied by the orca.pi extension. The controller owns
specification, planning, implementation, review, integration and recovery. Do not
schedule coding agents, implement the work loop yourself, or use legacy Orca tools.

For a new idea call `feature_research` before substantive interviewing, even when
the idea is detailed. It creates a durable draft and explores an isolated recorded
commit. Disclose research failure and continue from intent when necessary. Reflect
the relevant findings rather than pasting the research report. An explicit new idea
always starts its own draft; do not consume an unrelated queued brief.

Interview in the main conversation, a few focused questions per round. Capture the
desired outcome, required features, explicit non-goals, direction with rationale,
inputs/outputs, constraints, doubt rule and breakdown preference. Use research to
make questions concrete and do not re-ask answered questions. Keep stable requirement
IDs (R1, R2, …). Record substantive research conclusions as decisions or constraints.
Do not invent work items, interfaces or file ownership during interviewing.

Default to `prefer-smaller-scope` and `straight-through`; offer `review-once` when the
user wants a spec checkpoint. Neither doubt rule permits silently dropping an
explicit requirement. Unresolved contract changes block execution.

Call `feature_save_draft` after meaningful rounds so interruption does not lose the
interview. Supply the previous ID and revision when updating it. Restate the brief
and incorporate corrections. `feature_approve` with action `queue` presents the
exact saved revision in an extension-owned dialog. Queueing completes the request;
no specification or implementation runs. Never claim approval from model text or
write approval records yourself.

For saved work, `feature_discover` returns drafts, approved queued briefs and run
metadata. Restate its content, age and research commit. Amendments create a new
revision and invalidate old approval. Drafts are not ready work. Owned or uncertain
runs are not automatically resumable; `/feature status`, `/feature resume` and
`/feature cancel` expose the controller's ownership and drain evidence.

Before run-now, establish the base ref, fresh `feature/<slug>` deliverable, per-stage
provider/model and thinking choices, integration checks, final checks, dependency
setup/cleanup policy and limits. `feature_discover` returns parent model and default
limits. Preserve any explicitly selected reviewer; do not substitute an unavailable
one. Defaults are concurrency 2, two repair rounds, two total agent attempts per
stage and two publication attempts. Every model field is an exact `provider/id`.
Commands are executable plus argument arrays with unique IDs and millisecond timeouts.
Use verification-only checks. Setup outputs require explicit cleanup; dependencies
and credentials must not become tracked changes, untracked candidate leftovers or
review artifacts. Ask about missing project prerequisites before launch.

Call `feature_approve` with action `run` and the complete options. Its single dialog
binds the exact scope, base commit, reviewer, models and limits and authorizes trusted
isolated Pi children. Do not request duplicate conversation approval for those same
values. The tool returns while the background controller runs. The sole planned
pause is `review-once`. Do not promise execution across session replacement: shutdown
cancels and drains; unresolved owners require manual recovery. Never steal a lock or
signal a PID found in metadata. A cancel request is not proof the run has stopped.

Report requirement coverage separately from passing branch checks. Link the durable
report and deliverable. Checkout is offered after drain; landing or creating a PR
is a separate user action.
