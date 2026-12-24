// @vitest-environment happy-dom
import { Mount } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { stoppedPage } from '../src/web/shell/stopped-page.ts'
import { appeared } from './fixtures/appeared.ts'

/** A page's root whose own code cannot be fetched after it drew: what one lost file did to the shell. */
const LostCode = Mount.make('LostCode', { args: {} }, () => Effect.die(new TypeError('Failed to fetch dynamically imported module: /assets/keys.js')))

const Root = Html.component({ name: 'LostRoot', model: Schema.Null, message: Schema.Never }).make({
  init: () => null,
  update: {},
  view: h => h.main.onMount(LostCode({})).children('drawn'),
})

describe('a page whose shell failed', () => {
  it.effect('says that it stopped, why, and links to its own address', () =>
    Effect.gen(function* () {
      const host = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const element = document.createElement('div')
          document.body.append(element)
          return element
        }),
        element => Effect.sync(() => element.remove()),
      )
      yield* BrowserHost.mountEffect(Root, {}, host, { head: false, fallback: stoppedPage })
      const stopped = yield* appeared(host, '[data-page-stopped]')
      assert.include(stopped.textContent, 'The page stopped working')
      assert.include(stopped.textContent, 'Failed to fetch dynamically imported module')
      const reload = stopped.querySelector('a')
      assert.strictEqual(reload?.textContent, 'Reload the page')
      assert.strictEqual(reload?.getAttribute('href'), '')
      assert.strictEqual(reload?.getAttribute('target'), '_self')
    }).pipe(Effect.scoped),
  )
})
