# @notrecode/themes

Every theme of the owner's DSH plugins (dshfiles `@dshfiles/ui-styles`), as `Theme` UI contributions the web UI offers
in Settings › Appearance next to its built-in ones (graphite, warm, high contrast). A theme is data: dshfiles' seventeen
colour roles per scheme, where it comes from and under which licence, and an optional decoration drawn behind the
thread. `@notrecode/design/theme` places the roles on NOTREcode's semantic colors and fits every text role to WCAG
AA; turning the plugin off leaves the built-in themes.

| Theme                                                                                                                    | Schemes     | Decoration                                |
| ------------------------------------------------------------------------------------------------------------------------ | ----------- | ----------------------------------------- |
| Neutral, Slate blue, Moss, Warm contrast (dshfiles presets; Warm stone is notrecode's `default`)                         | light, dark | none                                      |
| Dracula (dark, the [spec](https://draculatheme.com/spec)'s Classic) and Alucard (light)                                  | light, dark | night sky in dark (`theme/night-sky`)     |
| Koi Pond                                                                                                                 | light, dark | koipond's Natural look (`theme/koi-pond`) |
| Halftone, Plotter Tide, Dither Dunes, Paper Garden                                                                       | light, dark | a scene per scheme (`theme/scene`)        |
| Honu Lagoon, Koi Mosaic                                                                                                  | light       | a scene (`theme/scene`)                   |
| Glyph Reef (notrecode's example of an animated Canvas 2D theme, Night Reef drawn live)                                   | dark        | `theme/glyph-reef`                        |
| Night Reef, Snow Pines, Braille Stars, Block Clouds, Vector Range, Departure Board, Blueprint, Deep Water, Aurora, Ember | dark        | a scene (`theme/scene`)                   |

## Decorations

A decoration is a `./theme/*` export whose default is `defineThemeDecoration` (`@notrecode/web-plugin/theme-decoration`): the
page hands it an element behind the thread and loads the chunk only while its theme shows. It moves, as DSH's
backdrops do, unless the person turns motion off (`web.theme.motion: false`) or the system asks for reduced motion: a
scene then shows its resting picture (its own reduced-motion rules applied always), the night sky its stars at full
brightness.

Moving, the resting picture shows first and a lazy chunk takes over, as dshfiles' scene and pond stages do:

1. A scene (`theme/scene-motion.ts`) is compiled once from its SVG (each moving part a picture, each CSS animation a
   track) and a worker draws it on an `OffscreenCanvas` (`vendor/dshfiles-stage/worker.ts`, 3.8 kB gz).
2. Koi Pond is an animated theme on NOTREcode's contract (`defineAnimatedTheme`, `@notrecode/web-plugin/theme-scene`,
   [docs/guide/animated-themes.md](../../docs/guide/animated-themes.md)): koipond's WebGL2 water, fish, pads and petals
   drawn with three.js by a worker (`vendor/dshfiles-stage/pond-worker.ts`, 151 kB gz) on a canvas bounded to ~0.9
   megapixels. Without hardware WebGL2 the still picture stays.

Each theme declares its frame budget (`animation.fps`): every one 60 (a scene whose CSS steps draws only when a step changes). Settings › Appearance ›
Motion's frame rate (`web.theme.fps`: 15, 24, 30 or 60) can lower it, never raise it; none draws while the tab is hidden
or unfocused or the system asks for reduced motion. The page's main thread only compiles a scene once; entry and initial
chunks carry none of it.

Measured 2026-12-05 on an M4 MacBook (headless Chromium, ANGLE Metal, 1280×800 @2x, 10 s trace): Snow Pines draws at
30 fps from a 60 Hz worker loop, p95 frame 0.3 ms, worker 0.4 % of a core, GPU process 2.5 %, page main thread under
20 ms of work. Koi Pond, 2026-12-06 on the bundled CLI (`node apps/cli/build.ts --no-binaries`, the build `notre-update`
makes): 60.1 fps, p95 frame 3.1 ms, worker 16 % of a core, GPU process 34 %, page main thread 3 % (it was 22.6 fps at
its old 24 cap, GPU process 52 %); a hidden tab or reduced motion draws no frame.

Design choices behind it:

1. **A theme declares its frame budget as data; the host owns playback** (Wallpaper Engine's split): pausing, the cap
   and the still picture under the canvas come from DSH's backdrops, ported with their worker split.
2. **A single-scheme theme paints its scheme whatever the mode**, as VS Code's colour themes do: a dark-only theme on a
   light page used to read its missing light half and draw flat.
3. **Text sits on solid surfaces, never on a masked or blurred band** (Arc's card over its frame, Raycast's bar over the
   wallpaper): the thread's column is one quiet sheet over the picture, a new thread has no sheet, and dshfiles' reading
   veil was dropped.
4. **A slow canvas shrinks itself first.** Each scene worker steps its canvas through 1, 0.75, 0.5 and 0.35 of its pixels
   while frames stay late (median tick gap over 1.25× the budget, or median draw over it, across 30 ticks) and back up
   after 4 s under 40 % of the budget (`AdaptiveResolution`, `@notrecode/web-plugin/theme-scene-resolution`). On the CPU
   path (SwiftShader, `verification/bench/theme-frames`) it took Snow Pines from 33.5 to 57.6 fps and Dither Dunes' worker
   from 98 % to 35 % of a core; Chrome on Linux often rasterises 2D canvases on the CPU while WebGL stays on the GPU.

## Provenance

1. Colours: generated from dshfiles @ `637e0b47` (MIT) by `scripts/port-dshfiles.ts`
   (`node plugins/themes/scripts/port-dshfiles.ts ~/dev/dshfiles` rewrites `src/catalog.gen.ts`); each theme's
   `provenance` names its source and licence.
2. Scenes: Claude Code `theme-examples` @ `893173fb`, Apache-2.0, unchanged under `src/vendor/theme-examples`
   (`NOTICE.md`, `LICENSE`).
3. Koi Pond: [koipond](https://github.com/Himanshu-Sangshetti/koipond) @ `c651e3f4`, MIT, its picture and renderer
   under `src/vendor/koipond` (`NOTICE.md`, `LICENSE`), with three.js 0.170.0 (MIT) in its worker.
4. The scene compiler, scene worker and pond worker: dshfiles `ui-styles` @ `407c8cf6`, MIT, under
   `src/vendor/dshfiles-stage` (`NOTICE.md`).

## Tests

`pnpm exec vitest run plugins/themes/test`
