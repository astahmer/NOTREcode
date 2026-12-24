import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelHandleShape } from '@notrecode/kernel/kernel-service'
import { inboxPlugin } from '@notrecode/inbox'
import { inboxList } from '@notrecode/inbox/contracts'
import { human } from '@notrecode/kernel-test/invocation'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Fiber, FileSystem, Path, Schema } from 'effect'
import { makeAttention } from '../src/attention.ts'

const esc = '\u001b'
const bel = '\u0007'

describe('process terminal notifications', () => {
  it.live('the ledger drops a log that is gone, forgets a stopped process, and stays bounded', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'processes-attention-' })
      const attention = yield* makeAttention({ home })
      const handle: KernelHandleShape = {
        current: Effect.succeed(yield* makeKernelWithBus([])),
        ready: Effect.succeed(yield* makeKernelWithBus([])),
        retired: Effect.never,
      }
      const kept = path.join(home, 'kept.log')
      const gone = path.join(home, 'gone.log')
      yield* fs.writeFileString(kept, '')
      yield* fs.writeFileString(gone, '')

      yield* attention.track({ name: 'kept', log: kept })
      yield* attention.track({ name: 'gone', log: gone })
      yield* fs.remove(gone)
      assert.strictEqual(yield* attention.scan(handle), 0)
      assert.deepStrictEqual(yield* ledgers(home), ['kept'], 'a log that no longer exists is never stat-ed again')

      yield* attention.forget('kept')
      assert.deepStrictEqual(yield* ledgers(home), [], 'a stopped process stops being scanned')

      yield* Effect.forEach(
        Array.from({ length: 300 }, (_, index) => `p${index}`),
        name => attention.track({ name, log: kept }),
        { discard: true },
      )
      assert.strictEqual((yield* ledgers(home)).length, 256, 'the ledger keeps a bounded set of entries')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('notifies whoever started the process once per escape, from the log end at start, across split writes', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'processes-attention-' })
      yield* Effect.provide(body(home), SqlitePlatform.node({ filename: path.join(home, 'notre.db') }))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('two loops that read the same log record each notification once, and a replaced log notifies again', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'processes-attention-' })
      yield* Effect.provide(twoLoops(home), SqlitePlatform.node({ filename: path.join(home, 'notre.db') }))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

const twoLoops = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin(), inboxPlugin])
    const alice = human('alice', { correlationId: 'corr' })
    const handle: KernelHandleShape = { current: Effect.succeed(kernel), ready: Effect.succeed(kernel), retired: Effect.never }
    const bodies = kernel.invoke(inboxList, {}).pipe(
      withInvocation(alice),
      Effect.map(inbox => inbox.items.map(item => item.body).sort()),
    )
    const log = path.join(home, 'web.log')
    yield* fs.writeFileString(log, '')
    const slow = yield* makeAttention({ home })
    const other = yield* makeAttention({ home })
    yield* slow.track({ name: 'web', log }).pipe(withInvocation(alice))

    // The slow loop has read the first escape and not saved its cursor when the other one reads it as well.
    const reading = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const held = { ...handle, ready: Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as(kernel)) }
    yield* fs.writeFileString(log, `${esc}]9;compiled${bel}`)
    const pass = yield* Effect.forkScoped(slow.scan(held))
    yield* Deferred.await(reading)
    yield* fs.writeFileString(log, `\n${esc}]9;compiled${bel}`, { flag: 'a' })
    assert.strictEqual(yield* other.scan(handle), 2, 'the same words twice in the log are two notifications')
    yield* Deferred.succeed(release, undefined)
    assert.strictEqual(yield* Fiber.join(pass), 0, 'the slow loop adds nothing')
    // It saved an older cursor than the other loop did, so the second escape is read once more.
    assert.strictEqual(yield* other.scan(handle), 0)
    assert.deepStrictEqual(yield* bodies, ['compiled', 'compiled'])

    // A new log starts at zero again: the same words at the same place are a new notification.
    yield* fs.writeFileString(log, `${esc}]9;compiled${bel}`)
    assert.strictEqual(yield* other.scan(handle), 1)
    assert.deepStrictEqual(yield* bodies, ['compiled', 'compiled', 'compiled'])
  })

const body = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin(), inboxPlugin])
    const person = human('alice', { correlationId: 'corr' })
    const thread = yield* kernel.invoke(threadsCreate, { title: 'Dev server' }).pipe(withInvocation(person))
    const alice = { ...person, scope: { thread: thread.id } }
    const handle: KernelHandleShape = { current: Effect.succeed(kernel), ready: Effect.succeed(kernel), retired: Effect.never }
    const log = path.join(home, 'web.log')
    yield* fs.writeFileString(log, `old ${esc}]9;before start${bel}\n`)
    const attention = yield* makeAttention({ home })
    yield* attention.track({ name: 'web', log }).pipe(withInvocation(alice))

    const append = (text: string) => fs.writeFileString(log, text, { flag: 'a' })
    yield* append(`ready ${esc}]777;notify;Dev server;listening on 5173`)
    assert.strictEqual(yield* attention.scan(handle), 0, 'an unterminated escape waits for the rest')
    yield* append(`${bel}\n${esc}]9;compiled${bel}`)
    assert.strictEqual(yield* attention.scan(handle), 2)
    assert.strictEqual(yield* attention.scan(handle), 0, 'a second pass sends nothing new')

    const inbox = yield* kernel.invoke(inboxList, {}).pipe(withInvocation(alice))
    assert.deepStrictEqual(
      inbox.items.map(item => ({ title: item.title, body: item.body, source: item.source, thread: item.thread })).sort((a, b) => a.body.localeCompare(b.body)),
      [
        { title: 'process web', body: 'compiled', source: { kind: 'process', id: 'web' }, thread: thread.id },
        { title: 'Dev server', body: 'listening on 5173', source: { kind: 'process', id: 'web' }, thread: thread.id },
      ],
    )
    const reopened = yield* makeAttention({ home })
    yield* append(`${esc}]9;after restart${bel}`)
    assert.strictEqual(yield* reopened.scan(handle), 1, 'the cursor survives a new plugin instance')
  })

/** The names the ledger holds on disk, sorted. */
const ledgers = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const stored = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ entries: Schema.Record(Schema.String, Schema.Unknown) })))(
      yield* fs.readFileString(path.join(home, 'processes', 'attention.json')),
    )

    return Object.keys(stored.entries).sort()
  })
