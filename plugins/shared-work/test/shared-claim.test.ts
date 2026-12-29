import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { sharedClient } from '@notrecode/shared-work/client'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Effect, FileSystem, Redacted, Ref, Schema } from 'effect'
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { previewItems, type PreviewRow } from '../src/preview.ts'

/** What the fixture service received: the path and the decoded command body of each POST. */
type Received = { readonly path: string; readonly body: typeof Body.Type }

/** The commands this test's fixture reads: the tag, and the fields a take or a hand-in carries. */
const Body = Schema.Struct({
  _tag: Schema.String,
  item: Schema.optionalKey(Schema.String),
  operation: Schema.optionalKey(Schema.String),
  epoch: Schema.optionalKey(Schema.String),
  number: Schema.optionalKey(Schema.Number),
  pullRequest: Schema.optionalKey(Schema.Number),
})
const now = 1_800_000_000_000
const freeItem = 'ab12cd34'
const heldItem = 'pq56rs78'

/** The list a workspace answers: one free row, and one row held by a person, with a pull request handed in. */
const list = {
  _tag: 'List',
  tag: 'invented-list-1',
  version: 3,
  epoch: 'invented-epoch',
  now,
  items: [
    { id: freeItem, title: 'Invented free task', text: 'Public text of the free task.', done: false, claim: null, pullRequest: null },
    {
      id: heldItem,
      title: 'Invented held task',
      text: 'Public text of the held task.',
      done: false,
      claim: { number: 2, holder: 'invented-holder', state: 'handed-in', endsAt: now + 600_000 },
      pullRequest: 42,
    },
  ],
}

/** The answer the service gives each command: a take is granted, a hand-in for a claim that ended is refused. */
const answer = (body: typeof Body.Type) =>
  body._tag === 'Take'
    ? { _tag: 'Granted', epoch: 'invented-epoch', claim: { number: 1, holder: 'invented-holder', state: 'taken', endsAt: now + 600_000 } }
    : { _tag: 'Refused', reason: 'claim-ended' }

/**
 * A small workspace service on an ephemeral port of this machine, answering the contract over real HTTP. It keeps every
 * command it receives, so a test reads what the client sent.
 */
const fixture = Effect.gen(function* () {
  const received = yield* Ref.make<ReadonlyArray<Received>>([])
  const publications = yield* Ref.make<ReadonlyArray<unknown>>([])
  const requests = yield* Ref.make(0)
  const app = Effect.gen(function* () {
    yield* Ref.update(requests, count => count + 1)
    const request = yield* HttpServerRequest.HttpServerRequest
    const path = request.url.split('?')[0] ?? ''
    if (request.method === 'GET' && path === '/workspaces/sample/list') return HttpServerResponse.jsonUnsafe(list)
    if (request.method === 'POST' && path === '/workspaces/sample/command') {
      const raw = yield* request.json.pipe(Effect.orDie)
      const body = yield* Schema.decodeUnknownEffect(Body)(raw).pipe(Effect.orDie)
      if (body._tag === 'Publish') {
        yield* Ref.update(publications, entries => [...entries, raw])

        return HttpServerResponse.jsonUnsafe({ _tag: 'Published', version: list.version + 1 })
      }
      yield* Ref.update(received, entries => [...entries, { path, body }])

      return HttpServerResponse.jsonUnsafe(answer(body))
    }

    return HttpServerResponse.jsonUnsafe({ message: 'Not in the fixture.', hint: 'Ask the fixture for a listed path.' }, { status: 404 })
  })
  const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
  yield* server.serve(app)

  return { url: HttpServer.formatAddress(server.address), received, requests, publications }
})

const resolve = () => Effect.succeed(Redacted.make('invented-token'))

it.effect('disconnected clients send nothing, including after a previous connection', () =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
    const { url, requests } = yield* fixture
    const lookups = yield* Ref.make(0)
    const client = sharedClient(directory, () => Ref.update(lookups, n => n + 1).pipe(Effect.andThen(resolve())))
    const disconnected = Effect.gen(function* () {
      yield* Effect.flip(client.list)
      yield* Effect.flip(client.preview)
      yield* Effect.flip(client.take({ item: heldItem, operation: 'op-invented-001' }))
    })
    yield* disconnected
    assert.strictEqual(yield* Ref.get(lookups), 0)
    assert.strictEqual(yield* Ref.get(requests), 0)
    yield* client.connect({ address: url, workspace: 'sample', alias: 'secret:TEST' })
    assert.strictEqual(yield* Ref.get(requests), 1)
    yield* client.disconnect
    yield* disconnected
    assert.strictEqual(yield* Ref.get(lookups), 1)
    assert.strictEqual(yield* Ref.get(requests), 1)
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provide(FetchHttpClient.layer)),
)

it.effect('Share sends exactly the reviewed public fields and preserves the other task', () =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
    const { url, publications } = yield* fixture
    const client = sharedClient(directory, resolve)
    yield* client.connect({ address: url, workspace: 'sample', alias: 'secret:TEST' })
    const row: PreviewRow = {
      id: freeItem,
      kind: 'item',
      state: 'open',
      text: 'Private draft',
      body: 'Public title: Keyboard navigation\nPublic text: Return focus to “Work” & keep selection.\nPrivate detail.',
    }
    const shown = yield* previewItems([row], [freeItem])
    const review = { ...(yield* client.preview), publicItems: shown }
    assert.deepEqual(shown, [{ id: freeItem, title: 'Keyboard navigation', text: 'Return focus to “Work” & keep selection.' }])
    const changed = yield* previewItems([{ ...row, body: 'Public title: Changed\nPublic text: Other.' }], [freeItem])
    assert.isTrue(yield* Effect.isFailure(client.share(review, changed)))
    assert.deepEqual(yield* Ref.get(publications), [])
    yield* client.share(review, yield* previewItems([row], [freeItem]))
    assert.deepEqual(yield* Ref.get(publications), [
      { _tag: 'Publish', replaces: list.version, items: [...shown, { id: heldItem, title: 'Invented held task', text: 'Public text of the held task.' }] },
    ])
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provide(FetchHttpClient.layer)),
)

it.effect('a shared row shows whether it can be taken, who holds it, until when and its pull request', () =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
    const { url } = yield* fixture
    const client = sharedClient(directory, resolve)
    yield* client.connect({ address: url, workspace: 'sample', alias: 'secret:TEST' })

    const listed = yield* client.list
    const [free, held] = listed.items
    assert.strictEqual(listed.workspace, 'sample')
    assert.strictEqual(free?.id, freeItem)
    assert.isTrue(free?.canTake)
    assert.isNull(free?.avatarInitial)
    assert.isFalse(held?.canTake)
    assert.strictEqual(held?.claim?.holder, 'invented-holder')
    assert.strictEqual(held?.claim?.endsAt, now + 600_000)
    assert.strictEqual(held?.avatarInitial, 'I')
    assert.strictEqual(held?.pullRequest, 42)
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provide(FetchHttpClient.layer)),
)

it.effect('a take and a hand-in send the claim they were given', () =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
    const { url, received } = yield* fixture
    const client = sharedClient(directory, resolve)
    yield* client.connect({ address: url, workspace: 'sample', alias: 'secret:TEST' })
    const before = (yield* Ref.get(received)).length

    // A repeated take with the same operation id: the service answers the same claim, so both sends carry that id.
    const first = yield* client.take({ item: heldItem, operation: 'op-invented-001' })
    const second = yield* client.take({ item: heldItem, operation: 'op-invented-001' })
    assert.strictEqual(first._tag, 'Granted')
    assert.strictEqual(second._tag, 'Granted')
    const takes = (yield* Ref.get(received)).slice(before)
    assert.deepStrictEqual(
      takes.map(entry => entry.body.operation),
      ['op-invented-001', 'op-invented-001'],
    )

    // The hand-in sends the item, epoch, number and pull request it was given. A refused answer comes back as refused.
    const handed = yield* client.handIn({ item: heldItem, epoch: 'invented-epoch', number: 2, pullRequest: 43 })
    assert.strictEqual(handed._tag, 'Refused')
    const handIns = (yield* Ref.get(received)).filter(entry => entry.body._tag === 'HandIn')
    assert.deepStrictEqual(handIns.at(-1)?.body, { _tag: 'HandIn', item: heldItem, epoch: 'invented-epoch', number: 2, pullRequest: 43 })

    // A pull request number of 0 fails before any request is sent.
    const sent = (yield* Ref.get(received)).length
    assert.isTrue(yield* Effect.isFailure(client.handIn({ item: heldItem, epoch: 'invented-epoch', number: 2, pullRequest: 0 })))
    assert.strictEqual((yield* Ref.get(received)).length, sent)
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provide(FetchHttpClient.layer)),
)
