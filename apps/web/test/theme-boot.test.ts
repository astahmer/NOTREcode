// @vitest-environment happy-dom
import { assert, describe, it, vi } from '@effect/vitest'
import { Effect } from 'effect'

/**
 * The page's start script paints the theme kept in this browser before the first frame. Red-first: it knew the three
 * built-in names only, so a plugin's theme started in the system's scheme and turned once the server answered.
 */

const root = document.documentElement

/** Runs the script as a page start does, over what this browser kept. */
const start = Effect.fn('theme boot test start')(function* (kept: { readonly theme: unknown; readonly css?: string }) {
  for (const name of ['scheme', 'schemeMode', 'theme']) delete root.dataset[name]
  document.getElementById('notre-theme-contributed')?.remove()
  localStorage.setItem('notrecode.theme', JSON.stringify(kept.theme))
  localStorage.setItem('notrecode.theme.css', kept.css ?? '')
  runs += 1
  yield* Effect.promise(() => import(/* @vite-ignore */ `file://${import.meta.dirname}/../public/theme-boot.js?run=${String(runs)}`))

  return { scheme: root.dataset['scheme'], theme: root.dataset['theme'], css: document.getElementById('notre-theme-contributed')?.textContent }
})
let runs = 0

describe('the page start paints the kept theme', () => {
  it.effect('a built-in theme and a plugin theme with its rules', () =>
    Effect.gen(function* () {
      const css = ':root[data-theme="koi-pond"]{--notre-color-bg:#123}'
      assert.deepStrictEqual(yield* start({ theme: { mode: 'light', name: 'default' }, css }), { scheme: 'light', theme: undefined, css: undefined })
      assert.deepStrictEqual(yield* start({ theme: { mode: 'dark', name: 'koi-pond' }, css }), { scheme: 'dark', theme: 'koi-pond', css })
      // Rules kept for another theme are not this one's.
      assert.deepStrictEqual(yield* start({ theme: { mode: 'light', name: 'dracula' }, css }), { scheme: 'light', theme: 'dracula', css: undefined })
    }),
  )

  it.effect('a kept value that is no theme paints nothing', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* start({ theme: { mode: 'blue', name: 'default' } }), { scheme: undefined, theme: undefined, css: undefined })
      assert.deepStrictEqual(yield* start({ theme: { mode: 'light' } }), { scheme: undefined, theme: undefined, css: undefined })
    }),
  )
})

/**
 * iOS focuses a field the page picked (New's composer) with no keyboard. Red-first: the phone bar stepped aside on that
 * focus alone and stayed away until the page was loaded again, so the script now says when the keyboard is away.
 */
describe('an iPhone page knows whether the keyboard is up', () => {
  it.effect('says it is down at the start, up once the visible area shrinks, and down again after', () =>
    Effect.gen(function* () {
      const view = Object.assign(new EventTarget(), { height: 844, width: 390, offsetTop: 0, scale: 1 })
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.stubGlobal('visualViewport', view)
          vi.stubGlobal('innerHeight', 844)
          vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)')
        }),
        () =>
          Effect.sync(() => {
            vi.unstubAllGlobals()
            vi.restoreAllMocks()
          }),
      )
      const said = () => ({ up: root.dataset['keyboard'] !== undefined, down: root.dataset['keyboardDown'] !== undefined })
      yield* start({ theme: { mode: 'dark', name: 'default' } })
      assert.deepStrictEqual(said(), { up: false, down: true })
      view.height = 500
      view.dispatchEvent(new Event('resize'))
      assert.deepStrictEqual(said(), { up: true, down: false })
      view.height = 844
      view.dispatchEvent(new Event('resize'))
      assert.deepStrictEqual(said(), { up: false, down: true })
    }).pipe(Effect.scoped),
  )
})

const androidUa = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
const desktopUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** Loads the start script over a fake phone screen and browser, restored when the test ends. */
const boot = Effect.fn('theme boot keyboard on a touch screen')(function* (options: { readonly userAgent: string; readonly maxTouchPoints: number }) {
  const view = Object.assign(new EventTarget(), { height: 844, width: 390, offsetTop: 0, scale: 1 })
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      vi.stubGlobal('visualViewport', view)
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(options.userAgent)
      vi.spyOn(navigator, 'maxTouchPoints', 'get').mockReturnValue(options.maxTouchPoints)
      delete root.dataset.keyboard
      delete root.dataset.keyboardDown
      root.style.removeProperty('--app-height')
      root.style.removeProperty('--app-top')
    }),
    () =>
      Effect.sync(() => {
        vi.unstubAllGlobals()
        vi.restoreAllMocks()
        delete root.dataset.keyboard
        delete root.dataset.keyboardDown
        root.style.removeProperty('--app-height')
        root.style.removeProperty('--app-top')
      }),
  )
  runs += 1
  yield* Effect.promise(() => import(/* @vite-ignore */ `file://${import.meta.dirname}/../public/theme-boot.js?run=${String(runs)}`))

  return view
})

const keys = () => ({
  up: root.hasAttribute('data-keyboard'),
  down: root.hasAttribute('data-keyboard-down'),
  appHeight: root.style.getPropertyValue('--app-height'),
  appTop: root.style.getPropertyValue('--app-top'),
})

describe('a touch screen knows whether the keyboard is up', () => {
  it.effect('a touch device that is no iPhone marks the keyboard only, and a changed width starts a keyboard-free height', () =>
    Effect.gen(function* () {
      const view = yield* boot({ userAgent: androidUa, maxTouchPoints: 5 })
      assert.deepStrictEqual(keys(), { up: false, down: true, appHeight: '', appTop: '' })
      view.height = 544
      view.dispatchEvent(new Event('resize'))
      assert.deepStrictEqual(keys(), { up: true, down: false, appHeight: '', appTop: '' })
      view.height = 844
      view.dispatchEvent(new Event('resize'))
      assert.deepStrictEqual(keys(), { up: false, down: true, appHeight: '', appTop: '' })
      view.width = 844
      view.height = 390
      view.dispatchEvent(new Event('resize'))
      assert.deepStrictEqual(keys(), { up: false, down: true, appHeight: '', appTop: '' }, 'a width change starts a keyboard-free height')
    }).pipe(Effect.scoped),
  )

  it.effect('a pinch zoom shrinks the visible part without being a keyboard', () =>
    Effect.gen(function* () {
      const view = yield* boot({ userAgent: androidUa, maxTouchPoints: 5 })
      view.scale = 2
      view.width = 195
      view.height = 422
      view.dispatchEvent(new Event('resize'))
      assert.deepStrictEqual(keys(), { up: false, down: true, appHeight: '', appTop: '' }, 'zoom at scale 2 keeps the same screen height')
      view.scale = 1
      view.width = 390
      view.height = 844
      view.dispatchEvent(new Event('resize'))
      assert.deepStrictEqual(keys(), { up: false, down: true, appHeight: '', appTop: '' })
    }).pipe(Effect.scoped),
  )

  it.effect('a turn of the phone while the keyboard is up leaves the keyboard state unknown until the new height grows', () =>
    Effect.gen(function* () {
      const view = yield* boot({ userAgent: androidUa, maxTouchPoints: 5 })
      view.height = 544
      view.dispatchEvent(new Event('resize'))
      assert.deepStrictEqual(keys(), { up: true, down: false, appHeight: '', appTop: '' })
      // Turned with the keyboard still up: the first height at the new width is not the keyboard-free one.
      view.width = 844
      view.height = 180
      view.dispatchEvent(new Event('resize'))
      assert.deepStrictEqual(keys(), { up: false, down: false, appHeight: '', appTop: '' }, 'neither attribute until the height grows')
      view.height = 390
      view.dispatchEvent(new Event('resize'))
      assert.deepStrictEqual(keys(), { up: false, down: true, appHeight: '', appTop: '' }, 'grown by more than 150: the keyboard is down')
    }).pipe(Effect.scoped),
  )

  it.effect('a desktop without a touch screen marks nothing', () =>
    Effect.gen(function* () {
      const view = yield* boot({ userAgent: desktopUa, maxTouchPoints: 0 })
      view.height = 544
      view.dispatchEvent(new Event('resize'))
      assert.deepStrictEqual(keys(), { up: false, down: false, appHeight: '', appTop: '' })
    }).pipe(Effect.scoped),
  )
})
