# Web preferences

The `web` built-in: preferences of the web UI that belong to the installation rather than to one browser (the theme,
the text size, folded tool calls, page regions, panel names and widths, the status bar's chips). It contributes no
operation: the page reads `web.*` through `config.get` and follows `config.changes`, so the CLI, an agent or another page
changing a value repaints every open page.

`web.regions` carries the page's own region list in its schema (`x-regions`, `src/regions-page.ts`), so Settings, the
CLI and an agent read the same regions. A phone's bottom bar is one of them (`shell.phone-bar`): its places are hidden,
shown and reordered like any other item; Settings is offered there and starts hidden.
