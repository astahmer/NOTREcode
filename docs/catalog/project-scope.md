---
readme: plugins/project-scope/README.md
---

Project bubbles in the web rail: All and one bubble per project choose the project of the views that follow one (Threads, VCS history), whose own project pickers hide while a layout turns scope on. Off by default; turned on, each layout says whether its bubbles choose the project.

## Use cases

1. **One project at a time**: press a project's bubble and the thread list and the VCS graph show that project only, with no picker to set twice.
2. **Juggling tabs of several projects**: focusing a tab moves the bubble to that tab's project, so the side views always name the project you are looking at.
3. **A look at another project without losing your place**: press another bubble; your tabs stay as they are, the active tab's project keeps a ring, and Back returns the side views to it.
4. **Everything at once**: All lists every project's threads grouped by project, each row with its project's colour.

## Settings

Turn the plugin on with `notre plugins enable project-scope`, then run "Toggle project scope" from the palette (`page.layout.projectscope`) on each layout that should use the bubbles.
