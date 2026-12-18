---
readme: plugins/views/README.md
---

Views: several workspaces side by side, each with a name, a colour, its projects and its own panel layout, switched from a bar on top of the page. Off by default.

## Use cases

1. **One workspace per client or task**: a "Client" view with its threads and terminals, a "Review" view with diffs; switching swaps the whole layout and each keeps its own.
2. **Set views aside without losing them**: `notre views disable` keeps the layout shown as the single one and parks the others; `notre views enable` brings them back unchanged.
3. **Switch from anywhere**: `notre views switch <id>`, the palette's `View: <name>` rows or the bar; an open page follows.
