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

`web.stackUnwrap` (`downward` by default) chooses whether foldable status rows above the composer open below (`downward`)
or above (`upward`, keeping the parent row under the pointer) their parent row (`StackUnwrap`, `@notrecode/web-plugin/stack-unwrap`).
