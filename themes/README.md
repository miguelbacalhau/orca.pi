Pi themes, auto-discovered by Pi from this directory.

`terminal.json` is a pass-through theme: every color is an ANSI slot (0-15) or
`""` (the terminal's default foreground), so Pi renders in whatever palette the
terminal is already using and follows it when that palette changes. Select it
once (`/settings`, or `"theme": "terminal"` in `settings.json`) and switching the
terminal's own theme re-themes Pi with no further edits.

The tradeoff is backgrounds: ANSI has no "slightly off the background" shade, so
the message and tool boxes (`userMessageBg`, `toolPendingBg`, `toolSuccessBg`,
`toolErrorBg`, `customMessageBg`) are left at the terminal default instead of
being tinted. User messages are marked by cyan text instead. Tool failures stay
visible for the built-in tools, which print their error text in the `error`
color (`edit`, `write`, `bash`'s exit code); a tool that falls back to the
generic result renderer — MCP tools, tools from other extensions — prints its
failure in `toolOutput` like any other output, and only the missing tint
distinguishes it. A theme pinned to one palette can tint those boxes and this
one cannot.
