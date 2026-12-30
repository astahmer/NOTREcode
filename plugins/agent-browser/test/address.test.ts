import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect } from 'effect'
import { typedAddress } from '../src/address.ts'
import { WordSearch } from '../src/word-search.ts'
import { browserNavigate } from '../src/contracts.ts'
import { browserPlugin } from '../src/plugin.ts'

/** Which addresses an agent opens by itself, which ones a person is asked about, and which ones never open. No browser starts here. */

const agent: Invocation = { participant: { id: 'agent', kind: 'agent' }, scope: {}, correlationId: 'address' }

const opens = definePlugin({
  id: 'fixture-opens',
  version: '1.0.0',
  setup: Effect.succeed([contribute(browserNavigate).impl({ name: 'opens', strength: 'normal', run: input => Effect.succeed({ threadId: input.threadId }) })]),
})

const outcomeOf = (url: string) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([browserPlugin({ enabled: true }), opens])

    return yield* kernel
      .invoke(browserNavigate, { threadId: 'thread', url })
      .pipe(withInvocation(agent), Effect.match({ onSuccess: () => 'opened', onFailure: error => error._tag }))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('the address of a thread browser', () => {
  it.effect.each([
    ['http://127.0.0.1:3000/', 'opened'],
    ['https://localhost:3000/', 'opened'],
    ['http://[::1]:3000/', 'opened'],
    ['https://example.com/', 'ApprovalRequired'],
    ['http://localhost.example.com/', 'ApprovalRequired'],
    ['http://192.168.1.1/', 'ApprovalRequired'],
    ['ftp://localhost/', 'OperationDenied'],
    ['file://localhost/', 'OperationDenied'],
    ['javascript://localhost/', 'OperationDenied'],
    ['chrome://version/', 'OperationDenied'],
    ['localhost:3000', 'OperationDenied'],
    ['not an address', 'OperationDenied'],
  ] as const)('%s: %s', ([url, outcome]) => Effect.map(outcomeOf(url), seen => assert.strictEqual(seen, outcome)))
})

describe('an address a person types', () => {
  it.each([
    ['5173', 'http://localhost:5173/'],
    [':8080/docs', 'http://localhost:8080/docs'],
    ['localhost:3000/a?b=1', 'http://localhost:3000/a?b=1'],
    ['app.localhost:3000', 'http://app.localhost:3000/'],
    ['192.168.1.20:8080', 'http://192.168.1.20:8080/'],
    ['example.com/docs', 'https://example.com/docs'],
    ['http://example.com', 'http://example.com/'],
    ['localhost', 'http://localhost/'],
    ['127.0.0.1/a', 'http://127.0.0.1/a'],
    ['[::1]:3000', 'http://[::1]:3000/'],
    ['box:3000', 'http://box:3000/'],
    ['intranet/', 'http://intranet/'],
    ['http://intranet', 'http://intranet/'],
    ['bücher.example', 'https://xn--bcher-kva.example/'],
    ['', undefined],
    ['d', undefined],
    ['two words', undefined],
    ['either/or', undefined],
    ['3.14', undefined],
    ['node.js', undefined],
    ['e.g.', undefined],
    ['file:///etc/passwd', undefined],
    ['javascript:alert(1)', undefined],
    ['http://me:secret@example.com', undefined],
  ])('%s: %s', (typed, url) => assert.strictEqual(typedAddress(typed), url))
})

describe('words a person types that are no address', () => {
  it.each([
    ['d', 'https://www.google.com/search?q=d'],
    ['  effect schema ', 'https://www.google.com/search?q=effect%20schema'],
    ['c# & "$&"', 'https://www.google.com/search?q=c%23%20%26%20%22%24%26%22'],
    ['javascript:alert(1)', 'https://www.google.com/search?q=javascript%3Aalert(1)'],
    ['me@example.com', 'https://www.google.com/search?q=me%40example.com'],
    ['\uD800', 'https://www.google.com/search?q=%EF%BF%BD'],
    ['', undefined],
    // Said to be wrong, and never handed to a search engine: a local file's path, a password.
    ['file:///etc/passwd', undefined],
    ['http://me:secret@example.com', undefined],
    ['http://me:secret@example.com now', undefined],
    ['me:secret@example.com', undefined],
    ['me:secret@example.com now', undefined],
  ])('%s: %s', (typed, url) => assert.strictEqual(WordSearch.addressOf(typed, WordSearch.google), url))
})
