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

`web.hiddenParts` (empty by default) leaves out fixed parts of the page that no slot lists, so `web.regions` cannot hide
them: the activity rail, the sidebar's header and list tools, a thread row's marks, the tabs, the thread header's launchers,
model chip and share button, the turn rail, the column handle, the context column, date dividers, answer receipts, the
composer's extras, the status bar, the thread search, the list's section headings, a row's actions, the archived link,
a message's copy button, a turn's outcome line, the open work fold, the composer's ⋯ and its folder chip (`PagePart`, `@notrecode/runtime-contracts/page-parts`). The page names them in
`data-hidden-parts` on its root and loads their rules only once one is hidden (`HiddenParts`,
`@notrecode/web-plugin/hidden-parts`); the command palette still opens every view a hidden part led to. A pack that
copies a calmer tool sets it.

`web.looks` (empty by default) draws some parts another way instead of hiding them: `flat-composer`, `call-chips`,
`model-names`, `top-transcript`, `turn-mark`, `approval-list`, `soft-corners`, `quiet-prose`, `roomy-start`,
`list-heading`, `header-rule` and `live-line` (`PageLook`; their rules in `@notrecode/web-plugin/page-looks-css`, loaded
only once a look is on). `web.composerPlaceholder` gives the idle message field its own line, `web.newThreadHeading` and
`web.newThreadPlaceholder` the new-thread page its heading and the line of its empty field, and `web.modeLabels` the
approval mode chip its own words per mode (`Auto accept edits`). Every open page follows a change; a pack sets them.
