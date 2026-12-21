// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ThreadLinks } from '../src/link.ts'
import pairRoute from '../src/web/pair-route.ts'

/**
 * The `#pair` page route: it takes the page only for a pairing link in the fragment. Any other fragment (a login link's
 * `#login=`, an anchor) leaves the page to the next route and the shell, with nothing mounted.
 */
const open = (hash: string) =>
  Effect.gen(function* () {
    if (pairRoute._tag !== 'Detached') return yield* Effect.die('the pairing route opens before any connection')
    const container = document.createElement('div')
    const took = yield* pairRoute.open({ container, address: { search: '', hash } })

    return { took, drawn: container.childElementCount }
  })

describe('the pairing page route', () => {
  it.effect('declines a page with no fragment, a login link or an anchor', () =>
    Effect.gen(function* () {
      for (const hash of ['', '#', '#login=code-1', '#section'])
        assert.deepStrictEqual(yield* open(hash), { took: false, drawn: 0 }, `${hash} is not a pairing link`)
    }),
  )

  it.effect('takes a thread link (M58): a phone with no invitation asks for that thread', () =>
    Effect.gen(function* () {
      const link = ThreadLinks.format('https://app.example/', {
        relay: 'wss://relay.example',
        rendezvous: 'rv-1',
        installation: 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK',
        thread: 'thr-42',
      })
      const took = yield* open(link.slice(link.indexOf('#')))
      assert.strictEqual(took.took, true)
      // A thread link missing its thread is malformed: nothing to ask for, so the page is left to the next route.
      assert.deepStrictEqual(yield* open(link.slice(link.indexOf('#')).replace(/&th=[^&]*/, '')), { took: false, drawn: 0 })
    }),
  )
})
