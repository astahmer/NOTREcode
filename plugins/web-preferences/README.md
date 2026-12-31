# Web settings

The `web` built-in: settings of the web UI that belong to the installation rather than to one browser (the theme,
the text size, folded tool calls, page regions, panel names and widths, the status bar's chips). It contributes no
operation: the page reads `web.*` through `config.get` and follows `config.changes`, so the CLI, an agent or another page
changing a value repaints every open page.

`web.regions` carries the page's own region list in its schema (`x-regions`, `src/regions-page.ts`), so Settings, the
CLI and an agent read the same regions. A phone's bottom bar is one of them (`shell.phone-bar`): its places are hidden,
shown and reordered like any other item; Settings is offered there and starts hidden.

`web.floatingPhoneLook` (off by default) switches a phone to the floating look: the bottom bar as a dock, pickers as sheets
from the bottom, calmer lists and headers. The page loads that look's code only while it is on (`PhoneLook`,
`@notrecode/web-plugin/phone-look`). `web.phoneBar`, which zen sets, keeps its own bar and takes the rest of the look.

`web.layoutPresets` declares named panel layouts as data, each `{ id, name, document }` (the document is the shape
`docklayout.get` and the dock presets hold). `web.layoutPreset` picks the one a browser profile with no saved layout starts
on, and the one Restore default layout returns to. The built-in `t3code` layout preset is always available first: the
thread sidebar on the left, review, files and the browser docked on the right, and the terminal drawer at the bottom. Unset,
or an id no preset names, keeps today’s layout (the thread list in a 320 px left sidebar and the new-thread page in the
middle). A saved layout on a device always wins until it is reset; the panel kinds a preset names must be ones the
installation has on.

`web.keymapPresets` declares named keymaps as data, each `{ id, name, bindings: [{ key, command, when?, surface, input? }] }`:
`key` is a chord in the shell’s grammar (`mod+b`, `Mod+Shift+A`, case-insensitive), `command` a typed page command id
(`page.sidebar.collapse`, `page.panel.open`, `page.thread.mark`) or operation id, `when` an optional context expression
(`composerFocus && !terminalFocus`), `surface` `web`, `tui` or `any`, and `input` optional command input where `{threadId}`
becomes the focused thread’s id. `web.keymapActive` picks the active preset per surface; `web.keymapBindings` holds the
person’s own bindings on top, replacing the preset binding of the same command. `notre tui` reads the same three settings
for the `tui` surface at start and answers a bound press with the TUI command it names. The built-in `t3code` keymap preset is
always available first, with the default shell keys mapped onto the page’s typed commands. A bound chord is answered
before the shell’s own binding for that key and runs the same typed command a palette row or WebMCP call does;
`page.layout.bottom.toggle` is the typed command for the bottom panel’s show/hide (`Ctrl+Alt+J`, its Hide button and the
built-in `mod+j` binding).

`web.hiddenParts` (empty by default) leaves out fixed parts of the page that no slot lists, so `web.regions` cannot hide
them: the activity rail, the sidebar's header and list tools, a thread row's marks, the tabs, the thread header's launchers,
model chip and share button, the turn rail, the column handle, the context column, date dividers, answer receipts, the
composer's extras and the status bar (`PagePart`, `@notrecode/runtime-contracts/page-parts`). The page names them in
`data-hidden-parts` on its root and loads their rules only once one is hidden (`HiddenParts`,
`@notrecode/web-plugin/hidden-parts`); the command palette still opens every view a hidden part led to. A pack that
copies a calmer tool sets it.
