# The threads over a folded sidebar's rail: 0, 3 and 12 of them, in four cells

The scene viewer (`apps/web/sandbox/`) draws the real island the layout puts over a folded rail
(`plugins/threads/src/ui/rail-threads.ts`, its `shell.rail-threads` slot, drawn by the layout's `railBelow`). This
directory is its matched matrix: one scene id per case, taken in the four cells a person compares — 1280 and 390, light
and dark — so two pictures of a case differ by the viewport and the theme alone.

| Case            | Threads shown                    | Scene                 |
| --------------- | -------------------------------- | --------------------- |
| `rail-none-*`   | none run, none wait              | `threads-rail-none`   |
| `rail-three-*`  | a question, a failed turn, a run | `threads-rail-three`  |
| `rail-twelve-*` | twelve, so four tiles and `+8`   | `threads-rail-twelve` |

The `1280-dark` cell is also the scene's canonical capture (`apps/web/artifacts/scene-threads-rail-*-1280-dark.webp`), so
the two names never disagree about the same picture.

A phone draws no rail: it opens the More sheet instead, so its cell is the same island re-framed at 390 px — the section's
own tiles at a phone's width — not a second layout.

## What produced them

`apps/web/test/scene-matched-matrix.system.test.ts`, in the browser it already boots for the worked matrix (G14 counts
one boot per file), driving the viewer built and served in memory by `serveSandbox()`:

```sh
NOTRECODE_SCREENSHOTS=1 node --run test:remote -- run system apps/web/test/scene-matched-matrix.system.test.ts
```

It opens each cell's link (`/?scene=<id>&viewport=<1280|390>&scheme=<light|dark>`), waits until the scene's own state is
drawn, checks the frame still names the case and the cell's viewport, and takes the picture — clipped to the island at 390
px, the whole frame at 1280. A light cell that matches its dark pair fails the test, so a theme that did not paint is
caught instead of shipped.

The rail's 60 px column in a picture is the viewer's frame (`apps/web/sandbox/islands.ts`, `railBox`), the width the real
rail has; the tiles inside are the island's own.

## The real app, folded: before and after

`rail-{none,three,twelve}-1280-<scheme>-{before,after}.webp` are the real dev app at 1280 × 800 with the sidebar folded,
in light and dark: `after` from this line, `before` from today's main, where the section does not exist — the same threads
and the same page in both, taken by the same case. `rail-tip-1280-<scheme>-after.webp` is the tip open on the first tile;
main draws no tile, so it has no before frame. There is no phone frame: a phone has no folded sidebar.

`apps/web/test/rail-r31.system.test.ts` takes them (G14 counts one boot per file, so the rail rides in that case's own):

```sh
NOTRECODE_SCREENSHOTS=1 node --run test:remote -- run system apps/web/test/rail-r31.system.test.ts
```

On a checkout before the section existed the same case writes the `before` frames and asserts nothing that rail cannot
draw.
