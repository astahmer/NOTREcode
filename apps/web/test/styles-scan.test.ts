import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, beforeAll, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { createServer } from 'vite'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { StylesheetSources, webViteConfig } from '../src/vite-config.ts'

/**
 * The web stylesheet guards, apart from `styles.test.ts` so the build's guards stay in the gate. One scan of every UI
 * source pays the CPU cost once for the whole file, outside the cases' own budgets: on a loaded gate host the same scan
 * alone took 32 s (plans/17 Q10).
 */
const extractor = StylesheetSources.extractor()
let sheet = ''

beforeAll(() => {
  sheet = extractor.load('\0yumcss:css.css') ?? ''
}, 120_000)

describe('web styles: the source scan', () => {
  it.layer(NodeServices.layer)(it => {
    // The button classes are shared: every Effect UI component uses one as its `class`, so all draw the same button. The
    // extractor folds a `css.class` call into the one atomic stylesheet at build time, and its scan of the sources is what proves these classes fold at all: nothing
    // imports them yet (each view's own migration chunk swaps its recipe for one), so no view would render broken to
    // show a call the extractor left unfolded — and a class it leaves unfolded ships no rule.
    it(
      'folds every shared button class into the atomic stylesheet',
      () => {
        /** A class name that starts with a digit is written as its hex escape (`3obni5` → `\33 obni5`). */
        const selector = (name: string) => name.replace(/^\d/u, digit => `\\${digit.codePointAt(0)!.toString(16)} `)
        const unfolded = Object.entries(buttonClasses).flatMap(([name, classes]) =>
          classes
            .split(' ')
            .filter(className => !sheet.includes(`.${selector(className)}`))
            .map(className => `${name}: ${className}`),
        )
        assert.deepStrictEqual(unfolded, [], 'a class the extractor did not fold ships no CSS: keep the css.class call literal')
        // What a view cannot get anywhere else: the inverse fill on tokens, its hover blend, and the phone floor.
        assert.include(sheet, 'background-color:var(--notre-color-fg)')
        assert.include(sheet, 'color-mix(in oklab, var(--notre-color-fg) 85%')
        assert.match(sheet, /@media \(max-width: 767px\)\{[^@]*min-height:var\(--notre-size-tap\)/u)
      },
      // CPU-bound, no timer to wait on: one single-threaded scan of every UI source. Linux x86-64, 2026-12-06: 8.1 s alone on
      // two idle cores (taskset -c 6,7), 8.7 s on one, 19.6 s on one core shared with a busy loop; macOS M-series at load
      // 40: 9.3-11.6 s. CI's 2-core VM runs two workers and timed out at 10 s.
      30_000,
    )

    // The page's stylesheet scans plugins only under src/ui or src/web (plus docklayout's src): a plugin file elsewhere
    // that imports the design css() helper ships no rule and breaks its view on the real page.
    it.effect('scans every built-in plugin file that imports the design css() helper', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(import.meta.dirname, '../../..')
        const files = yield* fs.glob('plugins/*/src/**/*.ts', { root })
        const outside = yield* Effect.forEach(
          files,
          file =>
            Effect.map(fs.readFileString(path.join(root, file)), source =>
              /\bfrom\s+['"]@notrecode\/design\/css['"]/u.test(source) && !/^plugins\/(?:[^/]+\/src\/(?:ui|web)\/|docklayout\/src\/)/u.test(file) ? [file] : [],
            ),
          { concurrency: 32 },
        )
        assert.deepStrictEqual(
          outside.flat(),
          [],
          'a plugin file that imports @notrecode/design/css must live under src/ui or src/web so the stylesheet scan finds it',
        )
      }),
    )

    // Guards yumcss's HMR scoping with the shell's extractor (scan rooted at the repository): before yumcss 0.1.0, a
    // screenshot or SQLite write pushed a stylesheet update into the page, and any change made
    // HMR reload the preset by a URL relative to the scan root (`/apps/web/src/web/design/css.ts`) that Vite, rooted at
    // apps/web, could not load, so the page showed the error overlay.
    it.effect(
      'only a change to a scanned source pushes a stylesheet update, and any change reloads the preset without failing',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const root = path.resolve(import.meta.dirname, '..')
          const server = yield* Effect.acquireRelease(
            Effect.promise(() =>
              createServer({ ...webViteConfig({ root, extractor }), plugins: [extractor], server: { middlewareMode: true, hmr: false, watch: null } }),
            ),
            server => Effect.promise(() => server.close()),
          )
          yield* Effect.promise(() => server.transformRequest('yumcss:css'))
          // A view importing `css` registers the preset as a composition, which HMR reloads on a change.
          yield* Effect.promise(() => server.transformRequest('/src/web/views/connection-notice.ts'))
          const pushed = (file: string) =>
            Effect.tryPromise(() => extractor.handleHotUpdate({ file: path.join(root, file), modules: [], server })).pipe(
              Effect.map(modules => (modules ?? []).map(module => module.id)),
              Effect.catch(error => Effect.succeed([`failed: ${String(error)}`])),
            )
          assert.deepStrictEqual(yield* pushed('artifacts/desktop-01-empty.png'), [])
          assert.deepStrictEqual(yield* pushed('.runtime/home/notrecode.db'), [])
          assert.deepStrictEqual(yield* pushed('src/web/shell/shell-view.ts'), ['\0yumcss:css.css'])
        }).pipe(Effect.scoped),
      // CPU-bound, no timer or watcher to wait on: it boots a Vite dev server, scans every UI source (most of the time)
      // and SSR-loads the preset on the first hot update. Linux x86-64, 2026-12-02: 3-4 s alone on two idle cores; 19 s
      // on one core of a box at load 24, of which 10-18 s is the scan. CI's 2-core VM runs two workers and timed out at 10 s.
      30_000,
    )
  })
})
