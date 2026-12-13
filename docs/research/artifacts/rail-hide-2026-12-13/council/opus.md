OUGABOUGA

**SHOWCASE**

**1. Fixes accidental removal? Yes.**
1. ✓ Accidental removal is gone. No click target on hover means no misclick. Removing now takes two deliberate steps (open the menu, pick the item), and Undo covers the rest.
2. ✓ Removal is still easy to find. Right-click is the standard place for this, the same as VS Code, the Dock and Chrome. The "+" under the tiles (undo.png) and "Organize rail…" show that the bar can be edited.
3. ⚠ Remaining risks:
   - Users who learned the hover x will find nothing. Consider a one-time hint the first time they hover.
   - "Close tab" and "Remove from strip" sit in the same menu, so users may mix them up.
   - Touch long-press can collide with drag-to-reorder.

**2. Screenshot issues that matter**
1. **The menu is the panel's tab menu, not a rail menu.** Pin, Rename, Open another in a tab, Close tab, Close other tabs, Close tabs to the right and Layout make 11 items for a rail tile. The rail actions come last and the removal is 9th of 11. Recommendation: put the rail actions (Collapse, Remove, Organize) first, or show only those on a rail tile.
2. **The wording mixes "strip" and "rail".** The menu says "Remove from strip" and "Organize rail…", and the toast says "strip". Pick one word. "Hide 'Usage'" (VS Code's wording) is clearest, because the item can come back.
3. **The icon is unclear.** The inward-arrows icon reads as "minimize". Collapse and Organize rail share the same panel icon. Use an eye-off icon for Hide, or no icons in this group.
4. **The toast is far from the action.** It sits bottom-right, about 1200 px from the rail. That's acceptable, but:
   - keep it on screen while hovered or focused, for at least 6–8 s;
   - announce it through `aria-live`;
   - let a keyboard shortcut reach Undo.
   
   The text is fine. Name the recovery path in it: "Hidden · Undo · restore via +".
5. ✓ The rail closes the gap cleanly when an item is removed (Storage moves up), and the "+" is a good place to add items back.

**3. Score vs VS Code activity bar**
1. Safety: 9. Undo beats VS Code, which has none.
2. Discoverability: 7. The removal is buried in a crowded tab menu.
3. Recovery: 8. VS Code's checklist of all views in the same menu restores an item in one click; Organize rail takes more steps.
4. Wording and icons: 6.

overall 7.5/10
