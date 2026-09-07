# menu-demo

Demo harness and manual verification procedure for
[`core/menu`](../../core/menu). The `/menu-demo` command opens a
settings menu over two demo properties — `sound` (a two-option boolean) and
`theme` (three options) — and echoes a UI-free `getSetting`/`setSetting`
round-trip around it, so one invocation shows both halves of the API: the
stateful menu that persists every change the moment it happens, and the
programmatic pair that reads and writes the same file with no TUI involved.

It is also the worked example future consumers copy: the menu is imported with a
plain relative TypeScript import,
`import { getSetting, openMenu, setSetting } from "../../core/menu/api.ts"` —
relative path, explicit `.ts` extension, and nothing but `api.ts` (never
`component.ts`, `store.ts`, `types.ts`, or `values.ts`; `api.ts` re-exports every
type, including `MenuDefinition`).

The demo declares its own settings file, `menu-demo`, which the store resolves to
`<cwd>/.pi/settings/menu-demo.json` — project-scoped, caller-named, and owned by
this demo alone.

## How to run

This directory lives outside the orca.pi extension — nothing in `demo/` is
reached from the root `index.ts`, and `demo/` is deliberately not a package
directory, keeping harness code out of the shipped extension surface. It is
loaded explicitly instead, which the `demo:menu` script does for you. From the
repository root:

```
bun run demo:menu
/menu-demo
```

`bun run demo:menu` expands to
`pi --tui-mode fullscreen --approve --no-extensions --offline --no-session -e demo/menu-demo/index.ts`.
`--approve` trusts project-local files for the run (without it Pi ignores them
and the command will not exist), `--no-extensions` skips extension discovery so
the repository's own orca.pi extension is not loaded and the session holds
exactly the harness, `--offline` skips startup network calls (the menu needs no
model), and `--no-session` keeps demo runs out of your session history. Pi
itself does not need to be installed globally — `bun run` puts the package's own
`node_modules/.bin/pi` on `PATH`.

Run it from the repository root: `ctx.cwd` is where the settings file lands, so
starting the session elsewhere writes the file elsewhere.

The startup banner lists only `menu-demo`: `--no-extensions` stops Pi from
following the `.pi/extensions` symlink to the repository's own orca.pi
extension, so nothing from `core/` is wired into the session — the harness
reaches the menu purely through its `api.ts` import. The demo loading at all is
itself the proof that the cross-directory jiti import resolves at runtime: a
broken import fails extension loading, not just `tsc`.

Progress and results are reported through `ctx.ui.notify` as one growing
transcript block: Pi replaces the previous notification while it is still the
last thing in the chat, so the demo re-sends every earlier line together with the
next instruction instead of letting each result be overwritten.

## Key contract

- Up/down navigate the property list.
- Left, right, and **space** each cycle the highlighted property to the *next*
  declared option, wrapping past the last one. There is no reverse cycle — left
  is not "previous"; all three keys advance.
- Enter drills into the highlighted property's option list: the current option is
  marked `[x]` and starts highlighted, the others `[ ]`.
- Enter in the drill-in list chooses the highlighted option and returns to the
  menu; ESC backs out without a change.
- ESC (or Ctrl+C) at menu level closes the menu. There is nothing to confirm —
  every change was already written when it happened.
- The menu line shows the option's raw **value** (`Sound: off`), not its label
  (`Off`); the value is what is persisted.

Help lines: `↑↓ navigate • ←→/space cycle • enter edit • esc close` in the menu,
`↑↓ navigate • enter choose • esc back` in the drill-in list.

## What one `/menu-demo` invocation does

1. Reads every declared key with `getSetting` and echoes
   `values before the menu: sound=… theme=…`.
2. Opens the menu with `openMenu` and waits for you to close it.
3. Re-reads the same keys and echoes `values after the menu: …` — a fresh read
   of the file, so it shows exactly what the menu persisted.
4. Flips `sound` with `setSetting` and reads it straight back with `getSetting`,
   echoing `setSetting sound=…; getSetting reads back: …`.

Step 4 runs on **every** invocation, so the file's `sound` value after a run is
always the opposite of what you left in the menu. The expected values below
account for that.

If persistence itself is broken, nothing aborts the walk: an unreadable settings
file makes step 1 echo `values before the menu failed: …`, a rejected `openMenu`
is echoed as `menu rejected: …` — stage-neutral, because `openMenu` reads the
file before it opens the menu and so rejects on a read failure as readily as on
the write failure of an in-menu change — and steps 3–4, which touch the same
file and so fail the same way, are echoed as `programmatic round-trip failed: …`. All three paths are covered by
`tests/demo/menu-demo/index.test.ts` rather than by the manual procedure.

## Manual procedure

Reproducible from a clean slate; run each step from the repository root and
compare against the expected values.

### Run 1 — defaults and plain close

```
rm -rf .pi/settings
bun run demo:menu
/menu-demo
```

- Transcript: `values before the menu: sound=off theme=system` — the declared
  defaults. Note `getSetting` alone creates no file.
- `ls .pi/settings` — still absent; the first file appears at the first write.
- Menu shows `Sound: off` and `Theme: system`.
- Press **ESC** immediately. Transcript adds
  `menu closed (ESC — nothing to confirm)`,
  `values after the menu: sound=off theme=system`, and
  `setSetting sound=on; getSetting reads back: on`.
- `cat .pi/settings/menu-demo.json` — exactly:

  ```json
  {
    "sound": "on"
  }
  ```

  Only the `setSetting` key is present: the ESC-only menu session wrote nothing.

### Run 2 — mid-session persistence, cycle, drill-in

Run `/menu-demo` again in the same session.

- Transcript: `values before the menu: sound=on theme=system`.
- Menu shows `Sound: on` (the persisted value, not the default) and
  `Theme: system`.
- Press **space** on `Sound` — the line becomes `Sound: off`. From a second
  terminal, *while the menu is still open*, `cat .pi/settings/menu-demo.json`:

  ```json
  {
    "sound": "off"
  }
  ```

  Save-per-change: the write already landed, mid-session.
- Press **down**, then **enter** on `Theme` — the drill-in list shows
  `[ ] Light`, `[ ] Dark`, `[x] System`, with System highlighted.
- Press **up** to highlight `Dark`, then **enter** — back at the menu with
  `Theme: dark`, and the file now holds both keys, 2-space-indented with a
  trailing newline, in first-write order (`sound` before `theme`, because
  `writeSetting` preserves existing entry order and appends new keys):

  ```json
  {
    "sound": "off",
    "theme": "dark"
  }
  ```

- Press **enter** on `Theme` again — the list now marks `[x] Dark` — then
  **ESC**. Back at the menu with `Theme: dark` and the file unchanged: a
  drill-in backout writes nothing.
- Press **ESC** to close. Transcript adds
  `values after the menu: sound=off theme=dark` and
  `setSetting sound=on; getSetting reads back: on`. Final file:

  ```json
  {
    "sound": "on",
    "theme": "dark"
  }
  ```

### Run 3 — survival across a fresh session

Quit Pi entirely, then:

```
bun run demo:menu
/menu-demo
```

- Transcript: `values before the menu: sound=on theme=dark` — the persisted
  values from Run 2, not the defaults, and the menu opens on them.

## Recorded results

Last performed: 2026-08-30, against `@earendil-works/pi-coding-agent` 0.84.3, by
driving a real `pi` TUI session (`bun run demo:menu`, 120x40 pty) with scripted
keystrokes and reading back the rendered frames. Three pty sessions were driven:
one running Run 1 alone from a deleted `.pi/settings` (where row 1b's `od -c`
byte check was made), one running Runs 1 and 2 back to back — again from a
deleted `.pi/settings`, in a single session as the procedure describes — and a
fresh session for Run 3, started against the file that session left behind. The
"while the menu is still open" reads were issued from outside the pty at the
recorded times, with the menu still on screen.

| Scenario                          | Expected                                                                                | Observed                                                                                                                                            | Status |
| --------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 0 — demo loads                    | `pi -e` loads the harness and `/menu-demo` exists                                        | Startup banner listed `[Extensions] menu, menu-demo, picker, subagents`; `/menu-demo` matched in the command palette with its description and ran     | pass   |
| 1a — defaults with no file        | `sound=off theme=system`; `getSetting` creates no file                                   | `values before the menu: sound=off theme=system`; menu rendered `→ Sound: off` / `Theme: system` with `↑↓ navigate • ←→/space cycle • enter edit • esc close`; `ls .pi/settings` at that moment: `No such file or directory` | pass   |
| 1b — ESC closes, writes nothing   | `menu closed (ESC — nothing to confirm)`; only the `setSetting` key on disk              | Transcript: `menu closed (ESC — nothing to confirm)`, `values after the menu: sound=off theme=system`, `setSetting sound=on; getSetting reads back: on`; file held exactly `{\n  "sound": "on"\n}\n` (confirmed byte-for-byte with `od -c`) | pass   |
| 2a — persisted value on reopen    | Second `/menu-demo` shows `sound=on`, still `theme=system`                                | `values before the menu: sound=on theme=system`; menu rendered `Sound: on` / `Theme: system`                                                          | pass   |
| 2b — space cycles in place        | `Sound: on` → `Sound: off`, wrapping through the declared options                         | One space on the highlighted `Sound` row redrew it as `→ Sound: off`; nothing else in the menu moved                                                  | pass   |
| 2c — mid-session persistence      | The file already holds the new value while the menu is still open                         | `cat` from outside the pty, menu still on screen: `{ "sound": "off" }` — the write had landed before the read                                        | pass   |
| 2d — drill-in renders marks       | `[ ] Light`, `[ ] Dark`, `[x] System`, System highlighted, `↑↓ navigate • enter choose • esc back` | Exactly that: `  [ ] Light` / `  [ ] Dark` / `→ [x] System` under a `Theme` sub-title, with that help line                                    | pass   |
| 2e — drill-in choice persists     | Enter on `Dark` returns to the menu with `Theme: dark`; both keys on disk in write order | Menu redrew as `Sound: off` / `→ Theme: dark`; file: `{\n  "sound": "off",\n  "theme": "dark"\n}` — `sound` first, as written                        | pass   |
| 2f — drill-in ESC writes nothing  | Backing out leaves value and file unchanged                                              | Re-entering the list showed `→ [x] Dark`; ESC returned to `→ Theme: dark`; file re-read identical: `{ "sound": "off", "theme": "dark" }`             | pass   |
| 2g — close after changes          | ESC closes; the post-menu read reflects the in-menu changes                              | `values after the menu: sound=off theme=dark`, then `setSetting sound=on; getSetting reads back: on`; final file `{ "sound": "on", "theme": "dark" }` | pass   |
| 3 — survives a fresh session      | A newly started Pi shows the persisted values, not the defaults                          | Second pty session: `values before the menu: sound=on theme=dark`, menu opened on `→ Sound: on` / `Theme: dark`                                       | pass   |
| 4 — write-failure rejection       | A failed `writeSetting` discards the change, closes the menu, and rejects `openMenu`      | **Not driven manually** — deliberately not part of this procedure (it needs an fs-permission trick); the store/menu contract is covered by `tests/core/menu/api.test.ts` and the demo's reporting of it by `tests/demo/menu-demo/index.test.ts` | not run |

To re-record, repeat the procedure above and replace the Observed/Status cells
with what you actually saw; never carry forward observations that were not made.

## Cleanup

Demo runs leave `.pi/settings/menu-demo.json` in the directory the session was
started from. Nothing garbage-collects it and `.gitignore` does not cover it, so
delete it yourself before committing:

```
rm -rf .pi/settings
```
