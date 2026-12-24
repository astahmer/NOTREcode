import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Deferred, Effect, Queue, Record, Schema, Stream } from 'effect'
import { detailLine, PaletteScopes, type ScopesRead } from '../src/web/views/palette-scopes.ts'

/** The muted line under a palette row: its own templates, and nothing the state's mark already says. */

describe("a palette row's muted line", () => {
  const over = { row: { project: '/Users/me/dev/notrecode', updatedAt: 1_700_000_000_000 }, now: 1_700_000_060_000 }

  it('reads the project name and the age, never a leading dot-path or the mark’s state word', () => {
    const detail = ['{project|name}', '{updatedAt|ago}']
    assert.match(detailLine(detail, over), /^notrecode · \d+[smhd]$/u)
  })

  it('keeps a scope whose templates say everything it wants (a backlog card) as it declared it', () => {
    assert.strictEqual(detailLine(['b:{id}', '{status|words}'], { row: { id: 'b-3', status: 'in-progress' }, now: 0 }), 'b:b-3 · In progress')
  })

  it('leads with the source, and falls back to the machine so an age never stands alone (council r4)', () => {
    const source = ['{project|name}', 'This machine']
    assert.strictEqual(detailLine(['{updatedAt|ago}'], over, source), 'notrecode · 1m')
    // No project: the row still says where it ran instead of a bare "now".
    assert.strictEqual(detailLine(['{updatedAt|ago}'], { row: { updatedAt: 1_700_000_059_000 }, now: 1_700_000_060_000 }, source), 'This machine · now')
  })

  it('drops a template whose field the row does not have, rather than leaving a separator behind', () => {
    assert.strictEqual(detailLine(['{missing}', '{status|words}'], { row: { status: 'todo' }, now: 0 }), 'Todo')
  })
})

const scope = (id: string, rank: number) => ({
  _tag: 'PaletteScope',
  plugin: id,
  id,
  title: id,
  rank,
  search: { operation: `${id}.search`, input: { query: '{query}' }, target: 'id' },
  recent: { title: 'Recent', operation: `${id}.list`, input: {}, target: 'id' },
  open: { command: 'page.open', input: {} },
})

/** Two scopes: `fast` answers at once, `slow` once `release` is done; each call by id is recorded in `asked`. */
const client = (asked: Array<string>, release: Deferred.Deferred<void>): KernelClient['Service'] => ({
  participant: { id: 'local', kind: 'human' },
  invoke: operation =>
    Schema.decodeUnknownEffect(operation.output)(operation.id === uiContributions.id ? [scope('slow', 1), scope('fast', 2)] : []).pipe(Effect.orDie),
  invokeById: operation =>
    Effect.sync(() => asked.push(operation)).pipe(
      Effect.andThen(operation.startsWith('slow') ? Deferred.await(release) : Effect.void),
      Effect.as([{ id: `${operation} row` }]),
    ),
  stream: operation => Stream.die(`no ${operation.id} in this test`),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

const targets = (read: ScopesRead) => Record.map(read.rows, rows => rows.map(row => row.target))

describe('the scopes answer one by one', () => {
  it.effect("a typed query gives a fast scope's rows while a slow one is still being read", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()
      const seen = yield* Queue.unbounded<ScopesRead>()
      yield* PaletteScopes.read({ query: 'x', threadId: '' }).pipe(
        Stream.runForEach(read => Queue.offer(seen, read)),
        Effect.provideService(KernelClient, client([], release)),
        Effect.forkScoped,
      )
      const offered = yield* Queue.take(seen)
      assert.deepStrictEqual([offered.waiting, targets(offered)], [['slow', 'fast'], {}])
      const first = yield* Queue.take(seen)
      assert.deepStrictEqual([first.waiting, targets(first)], [['slow'], { fast: ['fast.search row'] }])
      yield* Deferred.succeed(release, undefined)
      const last = yield* Queue.take(seen)
      assert.deepStrictEqual([last.waiting, targets(last)], [[], { slow: ['slow.search row'], fast: ['fast.search row'] }])
    }),
  )

  it.effect('a tab asks its own scope alone, so a slow one it does not list costs nothing', () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      const reads = yield* PaletteScopes.read({ query: 'x', threadId: '', tab: 'fast' }).pipe(
        Stream.runCollect,
        Effect.provideService(KernelClient, client(asked, yield* Deferred.make<void>())),
      )
      assert.deepStrictEqual(asked, ['fast.search'])
      assert.deepStrictEqual(reads.at(-1)?.waiting, [])
      assert.deepStrictEqual(
        reads.at(-1)?.scopes.map(each => each.id),
        ['slow', 'fast'],
      )
    }),
  )

  it.effect('the rows at rest come once, when every scope answered', () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()
      yield* Deferred.succeed(release, undefined)
      const reads = yield* PaletteScopes.read({ query: '', threadId: '' }).pipe(Stream.runCollect, Effect.provideService(KernelClient, client([], release)))
      assert.deepStrictEqual(reads.map(targets), [{ slow: ['slow.list row'], fast: ['fast.list row'] }])
    }),
  )
})
