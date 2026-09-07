# picker-demo

Demo harness and manual verification procedure for
[`core/picker`](../../core/picker). The `/picker-demo` command walks
the `pick()` API end to end — single pick, multi-select, async source with a
visible loading state, cancellation, and a failing source — and echoes what each
call returned. It is also the worked example future consumers copy: the picker is
imported with a plain relative TypeScript import,
`import { pick } from "../../core/picker/api.ts"` — relative path, explicit
`.ts` extension, and nothing but `api.ts` (never `component.ts`, `types.ts`, or
`options.ts`).

## How to run

This directory lives outside the orca.pi extension — nothing in `demo/` is
reached from the root `index.ts`, and `demo/` is deliberately not a package
directory, keeping harness code out of the shipped extension surface. It is
loaded explicitly instead, which the `demo` script does for you. From the
repository root:

```
bun run demo
/picker-demo
```

`bun run demo` is an alias for `bun run demo:picker`, which expands to
`pi --tui-mode fullscreen --approve --no-extensions --offline --no-session -e demo/picker-demo/index.ts`.
`--approve` trusts project-local files for the run (without it Pi ignores them
and the command will not exist), `--no-extensions` skips extension discovery so
the repository's own orca.pi extension is not loaded and the session holds
exactly the harness, `--offline` skips startup network calls, and
`--no-session` keeps demo runs out of your session history. Pi itself does not
need to be installed globally — `bun run` puts the package's own
`node_modules/.bin/pi` on `PATH`.

The demo loading at all is itself the proof that the cross-directory jiti import
resolves at runtime: a broken import fails extension loading, not just `tsc`.
Inside an already-running session, `/reload` picks up edits.

Scenario progress and results are reported through `ctx.ui.notify` as one
growing transcript block: pi replaces the previous notification while it is
still the last thing in the chat, so the demo re-sends every earlier result
line together with the next instruction instead of letting each result be
overwritten.

## Key contract

- Printable characters, **including space**, extend the filter query.
- Backspace edits the query.
- Up/down navigate the list.
- Enter confirms — the highlighted item in single mode, the toggled (possibly
  empty) set in multi mode.
- Tab toggles the highlighted item in multi mode; it is a no-op in single mode.
- ESC cancels, including while the async source is still loading.

## Scenarios and expected observations

1. **Single pick.** A titled list of rich items appears (label plus
   description). Typing narrows it case-insensitively across label, value, and
   description; backspace widens it again; enter returns the highlighted item,
   which the demo echoes as `picked: <label> (<value>)`.
2. **Multi-select.** Tab visibly flips the highlighted item's marker between
   `[ ]` and `[x]`; enter returns the toggled set, echoed as
   `picked N: <labels>`. Confirming with nothing toggled echoes
   `empty selection (confirmed with nothing toggled)` — deliberately distinct
   from cancellation.
3. **Async source.** A loading indicator is visible for ~1.5s, then the
   resolved list renders. Type after the loading state clears: filtering must
   narrow the resolved list the same way scenario 1 does (case-insensitively,
   across label, value, and description), and backspace must widen it again
   before enter echoes the highlighted item.
4. **Cancellation.** ESC from the rendered list (4a) and ESC during the
   loading state (4b) each dismiss the picker and echo `nothing was picked`,
   with no error.
5. **Failing source.** A deliberately rejecting source dismisses the picker and
   the demo reports the underlying error: `source failed as expected — demo
   source failed on purpose`.

## Recorded results

Last performed: 2026-08-29, against `@earendil-works/pi-coding-agent` 0.84.3,
by driving a real `pi` TUI session (`pi --approve --offline --no-session`,
120x40) with scripted keystrokes over a pty and reading back the rendered
frames. Three sessions were needed: one full walk (rows 1, 2, 3, 4a, 5), one
confirming multi-select with nothing toggled (row 2b), and one pressing ESC
early enough to land inside the loading window (row 4b).

These rows were recorded while the demo still lived at `extensions/picker-demo/`
and was auto-discovered. The move to `demo/picker-demo/` changed how the harness
is loaded, not any behaviour it observed, so the observations stand — but they
have not been re-driven through the `-e` invocation above. The later move of
the picker itself from `extensions/` to `core/` (the import is now
`../../core/picker/api.ts`) likewise changed only how the import resolves, and
the rows have not been re-driven after it either.

| Scenario                | Expected                                                                          | Observed                                                                                                                                             | Status |
| ----------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 1 — single pick         | Rich list; case-insensitive filter across label/value/description; enter echoes it | List showed all five fruits with descriptions; `SWEET` narrowed to `Apple / crisp and sweet`; five backspaces restored all five; `ban` left `Banana`; enter echoed `Scenario 1 result: picked: Banana (banana)` | pass   |
| 2 — multi toggle        | Tab flips `[ ]`/`[x]`; enter echoes the toggled set                               | All rows rendered `[ ]`; tab made `[x] Apple`; down + tab made `[x] Banana`; enter echoed `Scenario 2 result: picked 2: Apple, Banana`                | pass   |
| 2b — empty-set confirm  | Enter with nothing toggled echoes an empty selection, distinct from cancellation   | Enter on an untouched list echoed `Scenario 2 result: empty selection (confirmed with nothing toggled)`, in the same transcript where scenario 1's ESC had echoed `nothing was picked` | pass   |
| 3 — async loading       | Loading indicator visible ~1.5s, then the list renders **and filtering works on the resolved list** | `⠧ Loading…` with the `esc cancel` help line animated under the `Pick a fruit (async source)` title, then the five-item list rendered; filtering after resolution worked: `SUG` narrowed to `Date / dense and sugary` (case-insensitive, matched on the description), three backspaces restored all five, `cher` left `Cherry`; enter echoed `Scenario 3 result: picked: Cherry (cherry)` | pass   |
| 4a — ESC from the list  | Picker dismissed, echoes "nothing was picked", no error                            | ESC on the `Press ESC now` list echoed `Scenario 4a result: nothing was picked`                                                                       | pass   |
| 4b — ESC while loading  | Picker dismissed during loading, echoes "nothing was picked", no error             | With `⠸ Loading…` on screen ~0.35s into the `Press ESC during loading` spinner, ESC echoed `Scenario 4b result: nothing was picked`                   | pass   |
| 5 — failing source      | Picker dismissed, demo reports the underlying error                                | Echoed `Scenario 5 result: source failed as expected — demo source failed on purpose`, followed by `/picker-demo finished all five scenarios`         | pass   |

To re-record, repeat the procedure above and replace the Observed/Status cells
with what you actually saw; never carry forward observations that were not
made.
