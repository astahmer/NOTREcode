[0m
> build · deepseek-v4.1-flash-free
OUGABOUGA

1. Best four (plus one)
- **VS Code activity bar**: right-click tile → "Hide from Activity Bar", or drag tile out of the strip. Zero control inside the tile. Recover: right-click bar → checkbox list of views. Accident-proof because removal sits in a menu, behind an intentional gesture.
- **Discord server list**: right-click → Leave Server (confirm), or the hover `…` which appears *beside* the row, never on it. Drag out of a folder to ungroup.
- **macOS Dock**: no affordance at all. Drag icon far off the Dock (puff of smoke), or right-click → Options → Remove. Reversal free: drag back from Finder.
- **Chrome pinned tab**: small `×` on hover — safe only because the tab is ~180 px wide with slack, and accidental close is undone by Ctrl+Shift+T.
- (Slack: right-click → Remove from sidebar; the recovery list lives in Preferences → Sidebar.)

2. Copy / skip
Skip the hover-revealed remove on a 40 px tile. Fitts: an 18 px icon plus label leaves no slack, so a destructive sub-target inside a very frequent target eats loose clicks — exactly your 50% report. Hover is also dead on phone, so you build a long-press path anyway; one rare action, one path. Replace with: right-click / long-press → "Hide from strip"; drag-out as the fast path (8 px movement threshold, must end outside the strip); keyboard on focused tile → Menu key / Shift+F10, plus Delete. Copy Discord's rule: any secondary control sits *outside* the tile, not in it.

3. Cheap accidents
Hide is non-destructive, so: undo toast, 6 s ("Hidden · Undo"), plus a persistent **Hidden items** list in the strip's settings menu. No confirm dialog — rare + reversible = no modal. Standard is menu action + recoverable checkbox list (VS Code, Slack); the undo toast is what Chrome and Discord add for close. Do both.

4. Idea you'd miss
Render hidden items as **dimmed ghost tiles in place**, same index, in the settings list. Restore drops the item back in its original slot, so hiding a tile midway through a reorder never scrambles the order. Pair it with a "drop to hide" slot that materializes at the strip's end *only while dragging* — drag-off gets a visible target instead of a guess.

**Recommendation:** no hover remove; hide lives in the right-click / long-press menu plus drag-out, with an undo toast and in-place ghost rows for recovery.
