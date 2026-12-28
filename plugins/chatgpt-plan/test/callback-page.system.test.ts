import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { launchBrowser } from '@notrecode/web-testing'
import { Effect, Layer } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { makeSignIn } from '../src/sign-in.ts'
import { type FakeOptions, startFakeChatGpt } from './fixtures/fake-chatgpt.ts'
import { atT0, hostId } from './fixtures/vault.ts'

/** The browser is sent to an address that holds the one-time code: what its address bar and its Back list hold afterwards. */
const afterTheAnswer = (options: FakeOptions) =>
  Effect.gen(function* () {
    const server = yield* Layer.buildWithScope(yield* Effect.scope)(NodeHttpServer.layerTest)
    const fake = yield* startFakeChatGpt(options).pipe(Effect.provideContext(server))
    const sign = yield* makeSignIn({
      endpoints: { auth: fake.base, api: fake.base },
      hostId,
      listenMillis: 60_000,
      hold: () => Effect.void,
      withdraw: () => Effect.void,
    })
    const { address } = yield* sign.begin({ saved: null, differentAccount: false })
    const browser = yield* launchBrowser()
    return yield* Effect.promise(async () => {
      const page = await browser.newPage()
      const sent: Array<string> = []
      page.on('request', request => sent.push(request.url()))
      await page.goto(address)
      const text = await page.locator('p').innerText()
      const history = await (await page.context().newCDPSession(page)).send('Page.getNavigationHistory')
      return { text, sent, address: page.url(), history: history.entries.flatMap(entry => [entry.url, entry.userTypedURL]) }
    })
  }).pipe(atT0, Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)))

describe('the page a sign-in ends on', () => {
  for (const [name, options, said] of [
    ['a completed one leaves the code in neither the address bar nor the Back list', {}, 'Signed in.'],
    ['a refused one leaves the code in neither the address bar nor the Back list', { idToken: 'wrong-nonce' }, 'did not complete'],
  ] as const)
    it.live(
      name,
      () =>
        Effect.gen(function* () {
          const { text, sent, address, history } = yield* afterTheAnswer(options)
          assert.include(text, said)
          assert.isTrue(
            sent.some(url => url.includes('/auth/callback?code=')),
            'control: the browser was at the address with the code',
          )
          assert.strictEqual(new URL(address).pathname + new URL(address).search, '/')
          for (const url of history) assert.notMatch(url, /code=|\/auth\/callback/u)
        }),
      // A browser starts for it.
      60_000,
    )
})
