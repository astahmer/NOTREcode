[0m
> build · deepseek-v4.1-flash-free
OUGABOUGA

**SHOWCASE**

1. **Solves accidental removal?** ✓ Yes. Hover x gone → no one-click destructive target near the open target. Removal now needs a deliberate menu pick, like VS Code's "Hide from Activity Bar". Cost of a mistake drops to zero (toast Undo + durable "Organize rail…").
2. **Discoverability** ⚠ Removal is now right-click-only. That is standard, but invisible. Remaining risk: a user who never right-clicks never learns the tile has a menu at all — and long-press on touch is even less discoverable. Not a blocker (VS Code has the same shape), but the menu should not be the only path: a palette row / command for removal costs nothing.
3. **menu.png — tab commands leak into a rail menu.** Menu shows "Pin tab, Rename, Open another in a tab, Close tab, Close other tabs, Close tabs to the right" above "Remove from strip". Wrong domain: those act on the thread tab, not the tile. It buries and miscategorizes the only destructive rail action. A rail menu should hold only rail things: Collapse, Move up/down, Remove from strip, Organize rail…
4. **Wording split.** "Remove from **strip**" vs "Organize **rail**…". One noun, pick one. The toast repeats "strip"; fine only if the tile area is really called strip.
5. **Destructive item not separated.** "Remove from strip" sits flush under "Collapse", same weight, same icon style (diagonal arrow). Needs the existing divider above it. Mis-click is recoverable, but adjacency invites the same error class you just fixed.
6. **Minor.** Menu opens covering the Usage tile it targets (VS Code opens beside); cosmetic, not blocking.
7. **undo.png** ✓ Correct: label, bottom-right, "Undo" right-aligned, no overlap with composer/send. No close X is fine for auto-dismiss; "Organize rail…" covers late recovery.
8. **Score:** parity with VS Code removal, plus toast+Undo and a permanent restore list VS Code lacks (its hide is silent). Points lost only for menu content and noun split.

overall 8/10
