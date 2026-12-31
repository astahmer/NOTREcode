# Make your own animated theme

A theme is data a plugin contributes (`Theme` in `@notrecode/runtime-contracts/ui`): seventeen colour roles per scheme,
where it comes from, and optionally a **decoration** drawn behind the thread. A decoration that moves is an
**animated theme**: a still picture, and a scene a worker draws on a canvas, with Canvas 2D or WebGL2, at most as many
frames a second as the theme declares. NOTREcode owns the rest: loading the scene only when it may move, the worker, the
canvas size, pausing while the tab is hidden or unfocused, honouring reduced motion and the person's Motion switch, and
falling back to the still picture when the browser cannot draw it.

Three themes in `plugins/themes` are written this way: **Koi Pond** (WebGL2 with three.js, `src/theme/koi-pond.ts`),
**Glyph Reef** (Canvas 2D, `src/theme/glyph-reef.ts`, `glyph-reef-scene.ts`, `glyph-reef-worker.ts`) and **Koi Mosaic**
(Canvas 2D, `src/theme/koi-mosaic*.ts`: a light and a dark half from one worker, which reads its decoration name):
copy Glyph Reef to start, Koi Mosaic for a scene that asks per tile what covers it.

Prefer Canvas 2D for a tile, glyph or sprite scene and keep a frame to a few hundred draws: Chrome on Linux often
rasterises 2D canvases in software while WebGL runs on the GPU, so a full-window composite per frame costs a core
there (`verification/bench/theme-frames` measures both).

A theme made for one scheme (only `dark`, say) paints that scheme whatever the person's light/dark mode, as a dark-only
VS Code theme makes the window dark.

## 1. Declare it

In the plugin's theme entry, name the decoration module, the picture, and the frame budget:

```ts
dark: {
  colors: { bg: '#071226', /* …the other sixteen roles */ },
  decoration: { module: '@my-plugin/theme/my-scene', name: 'my-scene', animation: { fps: 60, continuous: true } },
},
```

`animation.fps` (1–120) is the most frames a second it draws. Settings › Appearance › Motion's frame rate can lower it,
never raise it. `animation.continuous` says the scene keeps moving (fish swim, dunes drift): only then does the theme
picker mark it Animated; a twinkle or shimmer in place says `false`. Leave `animation` out for a decoration that never
moves. Export the module from the plugin's
`package.json` (`"./theme/my-scene": "./src/theme/my-scene.ts"`) and run `node --run regen` so the page can load it.

## 2. The page half: a still picture and a scene

```ts
import { defineAnimatedTheme } from '@notrecode/web-plugin/theme-scene'

export default defineAnimatedTheme({
  // Drawn at once; the whole decoration whenever the theme may not move.
  still: () => {
    const picture = document.createElement('div')
    picture.style.cssText = 'position:absolute;inset:0;background:#071226 url(./still.webp) center/cover'
    return { picture }
  },
  // Loaded only when it may move.
  scene: () =>
    Promise.resolve({
      worker: () => new Worker(new URL('./my-scene-worker.ts', import.meta.url), { type: 'module' }),
    }),
})
```

Glyph Reef's still picture is its scene's first frame, drawn once on the page with the same drawing code the worker
runs, so motion starts from it without a jump. `still` may also return a `glass` element laid over the scene (the reading tint, `glassLayer` in `plugins/themes`) and a
`stop` for anything it started. `scene` may return `resolution`, the canvas's pixel size for a window; the default is the
window at its device ratio, bounded to ~1.5 megapixels.

## 3. The worker half: draw a frame

```ts
/// <reference lib="webworker" />
import { serveThemeScene } from '@notrecode/web-plugin/theme-scene-worker'

serveThemeScene({
  renderer: '2d', // or 'webgl2': refused on a software renderer, so a laptop without a GPU keeps the still picture
  start: context => frame => {
    context.fillStyle = '#071226'
    context.fillRect(0, 0, frame.width, frame.height)
    context.fillStyle = '#4fe6cf'
    context.fillRect(frame.width / 2 + Math.sin(frame.time) * 200, frame.height / 2, 20, 20)
  },
})
```

`start` runs once with the context and answers the frame function, or `undefined` when the scene cannot run here (a
missing extension). Each frame gets the canvas's `width` and `height` in pixels, `time` (seconds of scene time, which
stops while the scene is paused, so it resumes where it stopped) and `delta` (seconds since the last frame, at most 0.1).
Frames follow the display (`requestAnimationFrame` in the worker) capped at the budget. A throw, a lost WebGL context or
no context at all ends the worker and the page shows the still picture.

## 4. Check it

1. `pnpm exec vitest run plugins/themes/test`: the catalog decodes and every text role keeps WCAG AA over its colours.
2. Pick the theme in Settings › Appearance and record a browser trace (DevTools › Performance): the worker's
   `OffscreenCanvas::PushFrame` count over the trace is the frame rate. `node verification/bench/theme-frames/frames.ts --url <web
   url> [--gpu] [--cpu 4]` records one on a scratch installation (`verification/src/scratch/main.ts up`): without `--gpu`
   Playwright's Chromium draws on SwiftShader, the CPU path a Linux Chrome on a blocklisted driver takes. Koi Pond
   draws 60 fps on an M4 GPU; a hidden tab and reduced motion draw none.
3. Turn Motion off, or emulate `prefers-reduced-motion: reduce`: only the still picture shows, and no worker starts.
