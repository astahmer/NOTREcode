OUGABOUGA

**SHOWCASE**

**A. Best products** (from memory; not checked against current builds)

1. **VS Code activity bar.** Right-click a tile and choose *Hide 'X'*. Right-clicking empty bar space opens a checklist of every view, so you can hide and restore from one place. Tiles have no hover X. There is no undo, but restoring is one click away in the same menu.
2. **macOS Dock.** Drag an icon off the Dock and hold. A *Remove* label appears after a short delay, and the icon goes when you let go. You can also right-click and choose *Options → Remove from Dock*. The delay and the large drag distance block accidents, and a lock setting (`contents-immutable`) exists.
3. **JetBrains tool window bar.** Right-click a tile and choose *Hide / Remove from Sidebar*. Hidden windows sit behind a `⋯` "More tool windows" button at the end of the stripe, so recovery happens where the item used to be.
4. **Chrome pinned tabs.** Pinned tabs drop the close button on purpose, because they are small, high-traffic targets. You close one with a middle-click or Ctrl+W. This proves the point: icon-only tiles should have no X.
- iOS home screen, for touch: long-press opens a menu with *Remove App*, or enters jiggle mode with `−` badges, then asks for confirmation.

**B. Copy / skip**

1. Copy the context menu entry *Hide "X"* (VS Code / JetBrains). On keyboard: Shift+F10 or the Menu key, plus `Delete` on a focused tile, since keyboard focus is deliberate.
2. Copy recovery placed where people look: a `⋯` or "N hidden" entry at the end of the strip, plus the checklist in the settings menu.
3. Copy drag-off with a dwell delay (Dock) for desktop power users. It is optional.
4. Skip the hover X completely. A 40×48 tile is one Fitts target, so any destructive spot inside it will be hit by people aiming loosely. A corner badge can't be made big enough to grab on purpose and small enough to avoid by accident. Your 50% misfire rate confirms this.
5. Skip confirmation dialogs. Undo is cheaper (see C).
6. Touch: long-press opens the same menu with *Hide*. Don't add a jiggle mode just for this.

**C. Making mistakes cheap**

1. The standard pattern is an **undo toast**: "Hid Terminal · Undo", shown for about 6–8 s, focusable, with `aria-live=polite`, and Ctrl/Cmd+Z works while it is visible. Gmail, Slack and Linear all use this.
2. Recovery beyond that is the persistent hidden list (already planned).
3. Edit mode is only worth it for bulk rearranging, so make it a later, separate feature ("Customize strip…").

**D. Idea you might not think of**

1. **Tombstone slot.** After a hide, leave a 6–8 px dashed gap where the tile was until the session ends or the strip is next reordered. Clicking or focusing the gap restores the item to that exact spot. Undo lasts longer than any toast, needs no text, and keeps the item's position in its folder. That is the detail the hidden list loses.

**Recommendation:** drop the hover X. Hide through right-click / long-press / Delete, then show an undo toast, with a `⋯ N hidden` entry at the end of the strip for recovery.
