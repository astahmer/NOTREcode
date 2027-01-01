// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { LoadHosts, LoadOptions, StartBarEvents, StartBarMessage, StartBarNoDeps } from '../src/ui/start-bar-component.ts'
import { startMenuEvent } from '../src/ui-metadata.ts'

/**
 * The t3code keymap's composer chords (Mod+Shift+H, X, G) run `page.threads.startmenu`, a page event naming the focused
 * panel: only the message box start drawn in that panel opens its menu.
 */

const bar = (panel: string) =>
  Effect.map(
    HtmlScene.make(StartBarNoDeps, {
      id: `start-${panel}`,
      panel,
      project: '',
      host: '',
      mode: 'folder',
      base: '',
      pending: null,
      openHost: false,
    }),
    s =>
      s
        .resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: null, now: 0 }))
        .emitted(StartBarEvents.Loaded({ project: '', host: '', vcs: null, base: '', mode: 'folder' }))
        .resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: [] })),
  )

describe('page.threads.startmenu', () => {
  it.effect('host opens the Runs on menu of the named panel only', () =>
    Effect.gen(function* () {
      const named = yield* bar('p1')
      const other = yield* bar('p2')
      named.expect(Locator.attr('id', 'start-p1-host')).toHaveAttribute('aria-expanded', 'false')
      named.fireCustomEvent(startMenuEvent, { detail: { panel: 'p1', menu: 'host' } })
      other.fireCustomEvent(startMenuEvent, { detail: { panel: 'p1', menu: 'host' } })
      named.expect(Locator.attr('id', 'start-p1-host')).toHaveAttribute('aria-expanded', 'true')
      other.expectNone().expect(Locator.attr('id', 'start-p2-host')).toHaveAttribute('aria-expanded', 'false')
    }),
  )
})
