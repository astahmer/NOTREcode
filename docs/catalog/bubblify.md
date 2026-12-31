---
readme: plugins/bubblify/README.md
---

Project bubbles in the web rail: All and one bubble per project choose the project of the panels that follow one (Threads, VCS history), whose own project pickers hide while a layout turns scope on. Off by default; turned on, each layout says whether its bubbles choose the project.

## Use cases

1. **One project at a time**: press a project's bubble and the thread list and the VCS graph show that project only, with no picker to set twice.
2. **Juggling tabs of several projects**: focusing a tab moves the bubble to that tab's project, so the side panels always name the project you are looking at.
3. **A look at another project without losing your place**: press another bubble; your tabs stay as they are, the active tab's project keeps a ring, and Back returns the side panels to it.
4. **Open anything on that project**: with a bubble chosen, opening Workstreams or Secrets (palette, launcher, phone More sheet) opens it filtered on that project; its own picker still changes that panel only.
5. **Everything at once**: All lists every project's threads grouped by project, each row with its project's colour.
6. **One saved layout per context**: arrange the bubbles (drag, `+`, Remove from bubbles) and save the layout from the layout chip; applying that layout later brings back its bubbles in their order, so one saved layout serves one context (work, personal, a client).

## Settings

Turn the plugin on with `notre plugins enable bubblify`, then run "Toggle project scope" from the palette (`page.layout.projectscope`) on each layout that should use the bubbles.
