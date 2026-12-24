import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { layerStaticTokens } from '@notrecode/transport'
import { Effect } from 'effect'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'
import { artifactsDeliver, artifactsGet } from '../src/contracts.ts'
import { httpMount } from '../src/http-mount.ts'
import { alice, artifactsKernel, scratch } from './harness.ts'

/** The route a stored file's read handle opens, asked as a browser asks it. */
describe('the artifacts route', () => {
  it.live('shows a text file inline, and saves any file under the name the link gives with download=1', () =>
    Effect.gen(function* () {
      const kernel = yield* artifactsKernel({ scratch: yield* scratch })
      const route = yield* httpMount({
        kernel,
        prefix: '/artifacts/',
        entry: undefined,
        participant: alice.participant,
        authenticate: layerStaticTokens(new Map()),
        resolveSecret: () => Effect.succeed(undefined),
      })
      if (route === undefined) return assert.fail('the artifacts route was not mounted')
      const ask = (path: string) =>
        route.app.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request(`http://localhost${path}`))),
          Effect.map(response => HttpServerResponse.toWeb(response)),
        )
      const { files } = yield* kernel.invoke(artifactsDeliver, { files: [{ text: 'bonjour', name: 'notes.txt' }] })
      const { handle } = yield* kernel.invoke(artifactsGet, { id: files[0]?.id ?? '' })

      const shown = yield* ask(handle.path)
      assert.strictEqual(shown.headers.get('content-disposition'), 'inline; filename="notes.txt"')

      const saved = yield* ask(`${handle.path}&download=1&name=${encodeURIComponent('résumé "final".md')}`)
      assert.strictEqual(saved.status, 200)
      assert.strictEqual(
        saved.headers.get('content-disposition'),
        `attachment; filename="r_sum_ _final_.md"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22final%22.md`,
      )
      assert.strictEqual(yield* Effect.promise(() => saved.text()), 'bonjour')

      const broken = yield* ask(`${handle.path}&download=1&name=${encodeURIComponent('a\r\nset-cookie: x')}`)
      assert.strictEqual(broken.headers.get('content-disposition'), `attachment; filename="a__set-cookie: x"; filename*=UTF-8''a%0D%0Aset-cookie%3A%20x`)
      assert.isNull(broken.headers.get('set-cookie'))
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
