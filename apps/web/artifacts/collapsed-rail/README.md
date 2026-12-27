# The real app, folded, with 0, 3 and 12 threads over its rail

`rail-{none,three,twelve}-1280-<scheme>-{before,after}.webp` are the real dev app at 1280 × 800 with the sidebar folded,
in light and dark: `after` from the commit that draws the section over the rail (`plugins/threads/src/ui/rail-threads.ts`,
its `shell.rail-threads` slot, drawn by the layout's `railBelow`), `before` from the main it was built on, where that
section does not exist — the same threads and the same page in both, taken by the same case.
`rail-tip-1280-<scheme>-after.webp` is the tip open on the first tile; main draws no tile, so it has no before frame.
There is no phone frame: a phone has no folded sidebar.

| Case            | Threads shown                                     |
| --------------- | ------------------------------------------------- |
| `rail-none-*`   | none run, none wait, so the section draws nothing |
| `rail-three-*`  | a question, a failed turn and a run               |
| `rail-twelve-*` | twelve, so four tiles and `+8`                    |

`apps/web/test/rail-r31.system.test.ts` takes them (G14 counts one boot per file, so the rail rides in that case's own):

```sh
NOTRECODE_SCREENSHOTS=1 node --run test:remote -- run system apps/web/test/rail-r31.system.test.ts
```

On a checkout before the section existed the same case writes the `before` frames and asserts nothing that rail cannot
draw.

## The scene's own cells, drawn on demand

The same three cases exist as scenes (`threads-rail-none`, `threads-rail-three`, `threads-rail-twelve`,
`plugins/threads/ui/scenes.ts`), which the scene viewer (`apps/web/sandbox/`) draws in the four cells a person compares:
`/?scene=<id>&viewport=<1280|390>&scheme=<light|dark>`, clipped to the island at 390 px, the whole frame at 1280. Those
frames are not kept here: what the owner reviews is the real page above. Earlier rounds left them in this directory,
the 390 px cells among them at 52 bytes to 1 KB — no picture at all — so they are gone.

```sh
NOTRECODE_SCREENSHOTS=1 node --run test:remote -- run system apps/web/test/scene-matched-matrix.system.test.ts
```

That case checks each frame still names its case and its cell, and fails a light cell that matches its dark pair, so a
theme that did not paint is caught instead of shipped. The rail's 60 px column in a picture is the viewer's frame
(`apps/web/sandbox/islands.ts`, `railBox`), the width the real rail has; the tiles inside are the island's own.
