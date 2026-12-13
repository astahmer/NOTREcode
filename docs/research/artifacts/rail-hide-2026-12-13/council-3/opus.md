OUGABOUGA

**SHOWCASE**

1. ✓ **Q1 → (b) hide Collapse unless this tile's panel is open.** Collapse folds whole dock, but menu opened from Usage while Threads open. User expect action hit Usage, not Threads. Context-sensitive row fix that. (c) adds "Open" row; left-click already opens, so that row wasted. Reference: VS Code activity bar. Its icon menu has no collapse on inactive icons, and collapse lives on the active container.
2. ✓ **Q2 → (c) flatten into "Move to main area" and "Move to right sidebar" rows.** Submenu with only 2 items = extra hover for no gain. Label "Layout" also vague next to "Organize rail…": both sound like layout. Flat rows say exactly what happens to this view. Reference: VS Code view context menu ("Move to Panel", "Move to Secondary Side Bar" as direct rows); macOS HIG says avoid tiny submenus.
3. ✓ **Q3 → (b) separator between Collapse and the rail rows.** Collapse acts on dock (temporary, view state). Hide from rail and Organize rail… act on rail membership (persistent config). Different scope = different group. Separator also keeps misclick off Hide, which pulls the icon. Reference: VS Code activity bar menu groups "Hide 'X'" with the view-toggle checklist, apart from other actions.

Resulting menu (Threads open, right-click Usage):
```
Rename
Open another in a tab
─────
Move to main area
Move to right sidebar
─────
Hide from rail
Organize rail…
```
Right-click Threads (open) puts Collapse in its own group above the rail group.

1: b
2: c
3: b
