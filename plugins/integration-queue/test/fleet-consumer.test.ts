import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { IdleTime } from '@notrecode/kernel-test/idle-time'
import { Array, Clock, Deferred, Duration, Effect, Fiber, FileSystem, Layer, Option, Path, Queue, Ref } from 'effect'
import type { CheckoutMove } from '../src/landing-checkout.ts'
import { type ConsumerPorts, makeLandingConsumer, runConsumer } from '../src/landing-consumer.ts'
import { makeLandingLedger } from '../src/landing-ledger.ts'

/**
 * The consumer's lease and loop (integration-queue-step2 S9b) over a scratch state directory. Each port is a small
 * in-memory stand-in for the shell function it names, so the test reads the scheduling decisions: which batch goes to
 * which lane on which lander, what the ledger says, and when the consumer stops.
 */
type Calls = Ref.Ref<ReadonlyArray<string>>

/** Real files under a clock that jumps over the consumer's polls and watches. */
const platform = IdleTime.layer.pipe(Layer.provideMerge(NodeServices.layer))

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-consumer-' })
  const ledger = yield* makeLandingLedger({ directory })
  const calls: Calls = yield* Ref.make<ReadonlyArray<string>>([])
  const note = (text: string) => Ref.update(calls, list => [...list, text])
  const queued = Effect.map(ledger.latest, rows => Array.filter(rows, row => row.state === 'queued').map(row => `${String(row.seq)}:${row.branch}`)).pipe(
    Effect.orDie,
  )
  // The FIFO batch of every queued line, the shell's `next_batch_filtered` minus its scan rules.
  const next: ConsumerPorts['next'] = (_lander, exclude) =>
    Effect.gen(function* () {
      const lines = yield* queued
      const files = Option.isSome(exclude) ? yield* fs.readFileString(exclude.value.file) : ''
      const left = Option.isSome(exclude) ? Array.filter(lines, line => !files.includes(line.split(':')[1] ?? '')) : lines

      return Array.isReadonlyArrayEmpty(left) ? '' : `selected\n${left.join('\n')}\n`
    }).pipe(Effect.orDie)
  // A lane that lands every line it was given.
  const land: ConsumerPorts['lane'] = (lane, lander, _mode, lines) =>
    Effect.gen(function* () {
      yield* note(`lane ${String(lane)} ${lander} ${lines.map(line => line.branch).join(',')}`)
      yield* Effect.forEach(lines, line => ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
    }).pipe(Effect.orDie)
  const ports: ConsumerPorts = {
    next,
    queued,
    chooseFirst: () => Effect.succeed(Option.some({ lander: 'm1', driftOk: true })),
    chooseSecond: () => Effect.succeed(Option.none()),
    lane: land,
    syncTo: lander => note(`sync ${lander}`),
    stackable: () => Effect.succeed(false),
    lineFiles: (_host, branch) => Effect.succeed(Option.some(`${branch}.ts`)),
    probeBad: () => Effect.succeed(false),
    ownerAlive: () => Effect.succeed(false),
    stopOwner: (owner, keep) => note(keep.length === 0 ? `stop ${owner}` : `stop ${owner} keeping ${keep.join(',')}`),
    probeGate: () => Effect.succeed('gone'),
    // A re-attached gate that ends green: its lines pushed.
    attach: (lane, lander, lines, gate) =>
      Effect.gen(function* () {
        yield* note(`attach ${String(lane)} ${lander} ${lines.map(line => line.branch).join(',')} ${gate.token} ${String(gate.startedAt)}`)
        yield* Effect.forEach(lines, line => ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
      }).pipe(Effect.orDie),
    importLegacy: Effect.void,
    expire: Effect.void,
    tick: note('tick'),
    affinity: () => Effect.succeed(Option.none()),
    log: text => note(`log ${text}`),
  }
  type SelfUpdate = {
    readonly behind: Effect.Effect<Option.Option<CheckoutMove>>
    readonly moveTo: (move: CheckoutMove) => Effect.Effect<Option.Option<string>>
    readonly limit?: number
  }
  const consumer = (
    overrides: Partial<ConsumerPorts>,
    lanes = 2,
    stopWhenEmpty = true,
    selfUpdate = Option.none<SelfUpdate>(),
    landers: ReadonlyArray<string> = ['m1', 'cachy'],
    drain?: Effect.Effect<boolean>,
    pid = '777',
    pollMillis = 5,
  ) =>
    makeLandingConsumer({
      directory,
      ledger,
      ports: { ...ports, ...overrides },
      landers,
      lanes,
      laneMinPending: 1,
      laneTrySeconds: 0,
      pollMillis,
      heartbeatSeconds: 60,
      stopWhenEmpty,
      pid,
      hostname: 'here',
      selfUpdate: Option.map(selfUpdate, self => ({ every: 0, limit: 7200, ...self })),
      drain,
    })
  const details = (branch: string) => Effect.map(ledger.rows, rows => Array.filter(rows, row => row.branch === branch).map(row => `${row.state} ${row.detail}`))
  const notes = (branch: string) =>
    Effect.map(Effect.orDie(fs.readFileString(ledger.file)), text =>
      text.split('\n').flatMap(line => {
        const [, , lineBranch, state, ...detail] = line.split('\t')
        return lineBranch === branch && state === 'note' ? [detail.join('\t')] : []
      }),
    )

  return { fs, path, directory, ledger, calls, note, consumer, details, notes }
})

const behindMain: CheckoutMove = { from: 'a'.repeat(40), to: 'b'.repeat(40), drain: true, changed: 'tooling/land-queue/land-git.sh' }

describe('the landing consumer', () => {
  it.live('lands the queue on the first lane and gives the lease back', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      yield* t.ledger.enqueue('b', 'me')
      yield* t.fs.writeFileString(t.path.join(t.directory, '.verify-fails.1'), '1\n')
      yield* t.fs.writeFileString(t.path.join(t.directory, 'push.lane1.lock'), 'x\n')
      const consumer = yield* t.consumer({})
      const holder = yield* consumer.run()
      assert.isTrue(Option.isNone(holder))
      assert.deepStrictEqual(yield* t.details('a'), ['queued by=me', 'running batch of 2 on m1 (lane 1) mode=selected', 'pushed abc'])
      assert.deepStrictEqual(
        Array.filter(yield* Ref.get(t.calls), call => call !== 'tick'),
        ['sync m1', 'lane 1 m1 a,b'],
      )
      assert.isTrue((yield* Ref.get(t.calls)).includes('tick'))
      assert.isFalse(yield* t.fs.exists(t.path.join(t.directory, 'consumer.lock')))
      assert.isFalse(yield* t.fs.exists(t.path.join(t.directory, '.verify-fails.1')))
      assert.isFalse(yield* t.fs.exists(t.path.join(t.directory, 'push.lane1.lock')))
      assert.strictEqual(yield* t.fs.readFileString(t.path.join(t.directory, 'lane1')), 'idle\n')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('takes a line enqueued while it idles, and the next one once a lane is free, long before its next poll', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      const idle = yield* Deferred.make<void>()
      const landed = yield* Queue.unbounded<string>()
      const draining = yield* Ref.make(false)
      const lane: ConsumerPorts['lane'] = (_lane, _lander, _mode, lines) =>
        Effect.gen(function* () {
          for (const line of lines) yield* t.ledger.append(line.seq, line.branch, 'pushed', 'abc')
          yield* Queue.offer(landed, lines.map(line => line.branch).join(','))
        }).pipe(Effect.orDie)
      const consumer = yield* t.consumer(
        { lane, tick: Deferred.succeed(idle, undefined) },
        1,
        false,
        Option.none(),
        ['m1'],
        Ref.get(draining),
        '777',
        3_600_000,
      )
      const running = yield* consumer.run().pipe(Effect.forkChild)
      yield* Deferred.await(idle)
      const from = yield* Clock.currentTimeMillis
      yield* t.ledger.enqueue('a', 'me')
      assert.strictEqual(yield* Queue.take(landed), 'a')
      yield* t.ledger.enqueue('b', 'me')
      assert.strictEqual(yield* Queue.take(landed), 'b')
      // One look for `a`, one for the lane that landed it or for `b`: seconds, where the next poll is an hour away.
      assert.isAtMost((yield* Clock.currentTimeMillis) - from, 3000)
      yield* Ref.set(draining, true)
      yield* t.ledger.note({ seq: 1, branch: 'a', detail: 'wake' })
      yield* Fiber.join(running)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('asks again only at its poll while no lander can take the first lane, although it writes that down', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      const started = yield* Queue.unbounded<string>()
      const release = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const
      const asked = yield* Queue.unbounded<string>()
      const lane: ConsumerPorts['lane'] = (n, _lander, _mode, lines) =>
        Effect.gen(function* () {
          yield* Queue.offer(started, `${String(n)} ${lines.map(line => line.branch).join(',')}`)
          yield* Deferred.await(n === 1 ? release[0] : release[1])
          for (const line of lines) yield* t.ledger.append(line.seq, line.branch, 'pushed', 'abc')
        }).pipe(Effect.orDie)
      const chooseFirst: ConsumerPorts['chooseFirst'] = (_seq, branch) =>
        Effect.as(Queue.offer(asked, branch), branch === 'a' ? Option.some({ lander: 'm1', driftOk: true }) : Option.none())
      const consumer = yield* t.consumer(
        { lane, chooseFirst, chooseSecond: () => Effect.succeed(Option.some('cachy')) },
        2,
        false,
        Option.none(),
        ['m1', 'cachy'],
        undefined,
        '777',
        3_600_000,
      )
      yield* t.ledger.enqueue('a', 'me')
      const running = yield* consumer.run().pipe(Effect.forkChild)
      assert.strictEqual(yield* Queue.take(started), '1 a')
      yield* t.ledger.enqueue('b', 'me')
      assert.strictEqual(yield* Queue.take(started), '2 b')
      const from = yield* Clock.currentTimeMillis
      yield* t.ledger.enqueue('c', 'me')
      yield* Deferred.succeed(release[0], undefined)
      assert.deepStrictEqual([yield* Queue.take(asked), yield* Queue.take(asked)], ['a', 'c'])
      assert.isAtMost((yield* Clock.currentTimeMillis) - from, 3000, 'lane 1 was free, and its next batch waited for the poll')
      // Longer than one look: its own `no lander can land it` row must not start a turn that writes the next one.
      assert.isTrue(Option.isNone(yield* Queue.take(asked).pipe(Effect.timeoutOption(1500))))
      yield* Deferred.succeed(release[1], undefined)
      yield* Fiber.join(running)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('leaves a live consumer alone and takes a dead one over, stopping its gates and requeueing what it left running', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      const lock = t.path.join(t.directory, 'consumer.lock')
      yield* t.fs.makeDirectory(lock)
      yield* t.fs.writeFileString(t.path.join(lock, 'owner'), '123 there 0 landq run\n')
      const alive = yield* t.consumer({ ownerAlive: () => Effect.succeed(true) })
      assert.deepStrictEqual(yield* alive.run(), Option.some('123 there 0 landq run'))
      assert.notInclude(yield* Ref.get(t.calls), 'stop 123 there 0 landq run')
      const { seq } = yield* t.ledger.enqueue('a', 'me')
      yield* t.ledger.append(seq, 'a', 'running', 'batch of 1 on m1 (lane 1) mode=selected')
      yield* t.fs.writeFileString(t.path.join(t.directory, 'lane2'), 'cachyos\t1797887482\t9:b\n')
      const dead = yield* t.consumer({})
      assert.isTrue(Option.isNone(yield* dead.run()))
      const rows = yield* t.details('a')
      assert.deepStrictEqual(rows.slice(2), ['queued requeued: consumer 123 there gone', 'running batch of 1 on m1 (lane 1) mode=selected', 'pushed abc'])
      assert.include(yield* Ref.get(t.calls), 'stop 123 there 0 landq run')
      assert.strictEqual(yield* t.fs.readFileString(t.path.join(t.directory, 'lane2')), 'idle\n')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  describe('take-over of a consumer whose heartbeat stopped, its gate left on the lander', () => {
    /** A dead owner (`123 there`) that ran `a` on lane 1 on m1, its gate's token in the lane's push lock. */
    const orphaned = (t: Effect.Success<typeof fixture>) =>
      Effect.gen(function* () {
        const lock = t.path.join(t.directory, 'consumer.lock')
        yield* t.fs.makeDirectory(lock)
        yield* t.fs.writeFileString(t.path.join(lock, 'owner'), '123 there 0 landq run\n')
        const { seq } = yield* t.ledger.enqueue('a', 'me')
        yield* t.ledger.append(seq, 'a', 'running', 'batch of 1 on m1 (lane 1) mode=selected')
        yield* t.fs.writeFileString(t.path.join(t.directory, 'lane1'), `m1\t1797887482\t${String(seq)}:a\n`)
        yield* t.fs.writeFileString(t.path.join(t.directory, 'push.lane1.lock'), '1797887482-123-1-1\tm1\ta \t1797887482\t1797889000\n')
      })
    const pushLock = (t: Effect.Success<typeof fixture>) => t.fs.exists(t.path.join(t.directory, 'push.lane1.lock'))

    for (const state of ['running', 'ended', 'unknown'] as const) {
      it.live(`re-attaches to a gate the lander says is ${state}: no requeue, no gate stopped, recorded once`, () =>
        Effect.gen(function* () {
          const t = yield* fixture
          yield* orphaned(t)
          let lockKept = false
          const consumer = yield* t.consumer({
            probeGate: (lander, token) => t.note(`probe ${lander} ${token}`).pipe(Effect.as(state)),
            attach: (lane, lander, lines, gate) =>
              Effect.gen(function* () {
                lockKept = yield* pushLock(t).pipe(Effect.orElseSucceed(() => false))
                yield* t.note(`attach ${String(lane)} ${lander} ${lines.map(line => line.branch).join(',')} ${gate.token} ${String(gate.startedAt)}`)
                yield* Effect.forEach(lines, line => t.ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
              }).pipe(Effect.orDie),
          })
          assert.isTrue(Option.isNone(yield* consumer.run()))
          assert.deepStrictEqual((yield* t.details('a')).slice(1), [
            'running batch of 1 on m1 (lane 1) mode=selected',
            `running re-attached to its gate on m1 (lane 1): consumer 123 there gone, the gate still ${state}`,
            'pushed abc',
          ])
          const calls = yield* Ref.get(t.calls)
          assert.include(calls, 'probe m1 1797887482-123-1-1')
          assert.include(calls, 'stop 123 there 0 landq run keeping m1')
          assert.deepStrictEqual(
            Array.filter(calls, call => call.startsWith('attach') || call.startsWith('lane ') || call.startsWith('sync')),
            ['attach 1 m1 a 1797887482-123-1-1 1797887482'],
          )
          assert.isTrue(lockKept, 'the push lock holding the gate token was cleaned up before the lane re-attached')
          assert.strictEqual(yield* t.fs.readFileString(t.path.join(t.directory, 'lane1')), 'idle\n')
        }).pipe(Effect.scoped, Effect.provide(platform)),
      )
    }

    it.live('requeues only when the lander says the gate is gone, and stops what the old owner left there', () =>
      Effect.gen(function* () {
        const t = yield* fixture
        yield* orphaned(t)
        const consumer = yield* t.consumer({})
        assert.isTrue(Option.isNone(yield* consumer.run()))
        assert.deepStrictEqual((yield* t.details('a')).slice(1), [
          'running batch of 1 on m1 (lane 1) mode=selected',
          'queued requeued: consumer 123 there gone',
          'running batch of 1 on m1 (lane 1) mode=selected',
          'pushed abc',
        ])
        const calls = yield* Ref.get(t.calls)
        assert.include(calls, 'stop 123 there 0 landq run')
        assert.isFalse(calls.some(call => call.startsWith('attach')))
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )

    it.live('two servers taking over at once: one consumer re-attaches, the gate is recorded once', () =>
      Effect.gen(function* () {
        const t = yield* fixture
        yield* orphaned(t)
        // Each server reads the other as alive: only the dead owner is taken over.
        const overrides = {
          probeGate: () => Effect.succeed('running' as const),
          ownerAlive: (owner: string) => Effect.succeed(!owner.startsWith('123 ') && owner !== ''),
        }
        const [one, two] = yield* Effect.all([
          t.consumer(overrides, 2, true, Option.none(), ['m1', 'cachy'], undefined, '777'),
          t.consumer(overrides, 2, true, Option.none(), ['m1', 'cachy'], undefined, '778'),
        ])
        yield* Effect.all([one.run(), two.run()], { concurrency: 'unbounded' })
        const calls = yield* Ref.get(t.calls)
        assert.lengthOf(
          Array.filter(calls, call => call.startsWith('attach')),
          1,
        )
        assert.isFalse(
          calls.some(call => call.startsWith('lane ')),
          'a second consumer gated the re-attached line again',
        )
        const rows = yield* t.details('a')
        assert.lengthOf(
          Array.filter(rows, row => row.startsWith('pushed')),
          1,
        )
        assert.lengthOf(
          Array.filter(rows, row => row.startsWith('running re-attached')),
          1,
        )
        assert.isFalse(rows.some(row => row.startsWith('queued requeued')))
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )
  })

  it.live('drains: once asked, it starts no batch, lets the running lane finish, then gives the lease back', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const draining = yield* Ref.make(false)
      const lane: ConsumerPorts['lane'] = (_lane, _lander, _mode, lines) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(release)
          yield* Effect.forEach(lines, line => t.ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
        }).pipe(Effect.orDie)
      yield* t.ledger.enqueue('a', 'me')
      const consumer = yield* t.consumer({ lane }, 1, false, Option.none(), ['m1'], Ref.get(draining))
      const run = yield* Effect.forkChild(consumer.run())
      yield* Deferred.await(started)
      yield* Ref.set(draining, true)
      yield* t.ledger.enqueue('b', 'me')
      // Still gating: the lease is kept while the lane runs.
      assert.isTrue(yield* t.fs.exists(t.path.join(t.directory, 'consumer.lock')))
      yield* Deferred.succeed(release, undefined)
      assert.isTrue(Option.isNone(yield* Fiber.join(run)))
      assert.deepStrictEqual((yield* t.details('a')).at(-1), 'pushed abc')
      assert.deepStrictEqual(yield* t.details('b'), ['queued by=me'])
      assert.isFalse(yield* t.fs.exists(t.path.join(t.directory, 'consumer.lock')))
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('stops when no lander can take the batch, naming the skipped landers', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      yield* t.fs.writeFileString(t.path.join(t.directory, 'lander.skipped'), 'm1 (down), cachy (drift)\n')
      const consumer = yield* t.consumer({ chooseFirst: () => Effect.succeed(Option.none()) })
      yield* consumer.run()
      assert.deepStrictEqual(yield* t.details('a'), ['queued by=me', 'queued no lander can land it (m1 cachy: m1 (down), cachy (drift))'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('sends a lone line to the lander its last refusal gated on, and logs it', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      const asked = yield* Ref.make<ReadonlyArray<string>>([])
      const consumer = yield* t.consumer({
        affinity: () => Effect.succeed(Option.some('cachy')),
        chooseFirst: (_seq, _branch, affinity) =>
          Effect.as(
            Ref.update(asked, list => [...list, Option.getOrElse(affinity, () => '')]),
            Option.some({ lander: 'cachy', driftOk: true }),
          ),
      })
      yield* consumer.run()
      assert.deepStrictEqual(yield* Ref.get(asked), ['cachy'])
      const logs = Array.filter(yield* Ref.get(t.calls), line => line.startsWith('log '))
      assert.strictEqual(logs.length, 1)
      assert.match(logs[0] ?? '', /^log === \d{4}-\d\d-\d\d \d\d:\d\d:\d\d affinity: a goes to cachy first \(its last refusal gated there\)$/u)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('admits a second lane on another idle lander for lines that miss the running batch files', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      const release = yield* Deferred.make<void>()
      // Lane 1 holds its gate until lane 2 has started; the first batch is `a` alone.
      const consumer = yield* t.consumer({
        next: (_lander, exclude) =>
          Effect.gen(function* () {
            const rows = Array.filter(yield* t.ledger.latest, row => row.state === 'queued')
            if (Option.isNone(exclude)) return rows[0] === undefined ? '' : `selected\n${String(rows[0].seq)}:${rows[0].branch}\n`
            const files = yield* t.fs.readFileString(exclude.value.file)
            const left = Array.filter(rows, row => !files.includes(`${row.branch}.ts`))

            return Array.isReadonlyArrayEmpty(left) ? '' : `selected\n${left.map(row => `${String(row.seq)}:${row.branch}`).join('\n')}\n`
          }).pipe(Effect.orDie),
        chooseSecond: (_seq, _branch, exclude) => Effect.succeed(exclude.includes('m1') ? Option.some('cachy') : Option.none()),
        lane: (lane, lander, _mode, lines) =>
          Effect.gen(function* () {
            yield* t.note(`lane ${String(lane)} ${lander} ${lines.map(line => line.branch).join(',')}`)
            if (lane === 1) {
              yield* t.ledger.enqueue('b', 'me')
              yield* Deferred.await(release)
            } else yield* Deferred.succeed(release, undefined)
            yield* Effect.forEach(lines, line => t.ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
          }).pipe(Effect.orDie),
      })
      yield* consumer.run()
      assert.deepStrictEqual(yield* t.details('b'), ['queued by=me', 'running batch of 1 on cachy (lane 2) mode=selected', 'pushed abc'])
      assert.strictEqual(yield* t.fs.readFileString(t.path.join(t.directory, 'lanes.files')), 'a.ts\n')
      assert.deepStrictEqual(
        Array.filter(yield* Ref.get(t.calls), line => line.startsWith('lane ')),
        ['lane 1 m1 a', 'lane 2 cachy b'],
      )
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('admits a third lane on the lander neither running lane holds, missing both batches files', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      const release = yield* Deferred.make<void>()
      const asked = yield* Ref.make<ReadonlyArray<string>>([])
      const consumer = yield* t.consumer(
        {
          next: (_lander, exclude) =>
            Effect.gen(function* () {
              const rows = Array.filter(yield* t.ledger.latest, row => row.state === 'queued')
              if (Option.isNone(exclude)) return rows[0] === undefined ? '' : `selected\n${String(rows[0].seq)}:${rows[0].branch}\n`
              const files = yield* t.fs.readFileString(exclude.value.file)
              yield* Ref.update(asked, list => [...list, files.trim().split('\n').join(',')])
              const left = Array.filter(rows, row => !files.includes(`${row.branch}.ts`))

              return Array.isReadonlyArrayEmpty(left) ? '' : `selected\n${left.map(row => `${String(row.seq)}:${row.branch}`).join('\n')}\n`
            }).pipe(Effect.orDie),
          chooseSecond: (_seq, _branch, exclude) => Effect.succeed(Array.findFirst(['m1', 'cachy', 'emi'], lander => !exclude.includes(lander))),
          lane: (lane, lander, _mode, lines) =>
            Effect.gen(function* () {
              yield* t.note(`lane ${String(lane)} ${lander} ${lines.map(line => line.branch).join(',')}`)
              if (lane === 1) yield* t.ledger.enqueue('b', 'me')
              if (lane === 2) yield* t.ledger.enqueue('c', 'me')
              if (lane === 3) yield* Deferred.succeed(release, undefined)
              else yield* Deferred.await(release)
              yield* Effect.forEach(lines, line => t.ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
            }).pipe(Effect.orDie),
        },
        3,
        true,
        Option.none(),
        ['m1', 'cachy', 'emi'],
      )
      yield* consumer.run()
      assert.deepStrictEqual(yield* t.details('c'), ['queued by=me', 'running batch of 1 on emi (lane 3) mode=selected', 'pushed abc'])
      assert.deepStrictEqual(yield* Ref.get(asked), ['a.ts', 'a.ts,b.ts'])
      assert.deepStrictEqual(
        Array.filter(yield* Ref.get(t.calls), line => line.startsWith('lane ')),
        ['lane 1 m1 a', 'lane 2 cachy b', 'lane 3 emi c'],
      )
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('writes once why lane 2 passed over a line: the file it shares with lane 1', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      const release = yield* Deferred.make<void>()
      const changed = new Map([
        ['a', 'a.ts\nshared.ts\nboth.ts'],
        ['b', 'b.ts\nshared.ts\nboth.ts'],
        ['c', 'c.ts'],
      ])
      const lineFiles: ConsumerPorts['lineFiles'] = (_host, branch) => Effect.succeed(Option.fromNullishOr(changed.get(branch)))
      const consumer = yield* t.consumer({
        lineFiles,
        next: (_lander, exclude) =>
          Effect.gen(function* () {
            const rows = Array.filter(yield* t.ledger.latest, row => row.state === 'queued')
            if (Option.isNone(exclude)) return rows[0] === undefined ? '' : `selected\n${String(rows[0].seq)}:${rows[0].branch}\n`
            const files = (yield* t.fs.readFileString(exclude.value.file)).split('\n')
            const left = Array.filter(rows, row => !(changed.get(row.branch) ?? '').split('\n').some(name => files.includes(name)))

            return Array.isReadonlyArrayEmpty(left) ? '' : `selected\n${left.map(row => `${String(row.seq)}:${row.branch}`).join('\n')}\n`
          }).pipe(Effect.orDie),
        chooseSecond: (_seq, _branch, exclude) => Effect.succeed(exclude.includes('m1') ? Option.some('cachy') : Option.none()),
        lane: (lane, lander, _mode, lines) =>
          Effect.gen(function* () {
            yield* t.note(`lane ${String(lane)} ${lander} ${lines.map(line => line.branch).join(',')}`)
            if (lane === 1 && lines[0]?.branch === 'a') {
              yield* t.ledger.enqueue('b', 'me')
              yield* t.ledger.enqueue('c', 'me')
              yield* Deferred.await(release)
            }
            if (lane === 2) yield* Deferred.succeed(release, undefined)
            yield* Effect.forEach(lines, line => t.ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
          }).pipe(Effect.orDie),
      })
      yield* consumer.run()
      const waits = Array.filter(yield* t.details('b'), detail => detail.startsWith('queued waits'))
      assert.deepStrictEqual(waits, ['queued waits for lane 1: shares shared.ts and 1 more with its batch'])
      assert.deepStrictEqual(
        Array.filter(yield* t.details('c'), detail => detail.startsWith('queued waits')),
        [],
      )
      assert.isTrue(Array.contains(yield* Ref.get(t.calls), 'lane 2 cachy c'))
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('asks for lines that share files only while lane 2 can gate on top of lane 1, naming its lines', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      const release = yield* Deferred.make<void>()
      const asked: Array<string> = []
      const consumer = yield* t.consumer({
        next: (_lander, exclude) =>
          Effect.gen(function* () {
            const rows = Array.filter(yield* t.ledger.latest, row => row.state === 'queued')
            const first = rows[0] === undefined ? '' : `selected\n${String(rows[0].seq)}:${rows[0].branch}\n`
            if (Option.isNone(exclude)) return first
            asked.push(exclude.value.onTopOf?.join(',') ?? 'none')

            return exclude.value.onTopOf === undefined ? '' : first
          }).pipe(Effect.orDie),
        // Lane 1's commit is not staged at lane 2's first try.
        stackable: lane => Effect.sync(() => lane === 2 && asked.length > 0),
        chooseSecond: (_seq, _branch, exclude) => Effect.succeed(exclude.includes('m1') ? Option.some('cachy') : Option.none()),
        lane: (lane, _lander, _mode, lines) =>
          Effect.gen(function* () {
            yield* t.note(`lane ${String(lane)} ${lines.map(line => line.branch).join(',')}`)
            if (lane === 1) {
              yield* t.ledger.enqueue('b', 'me')
              yield* Deferred.await(release)
            }
            if (lane === 2) yield* Deferred.succeed(release, undefined)
            yield* Effect.forEach(lines, line => t.ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
          }).pipe(Effect.orDie),
      })
      yield* consumer.run()
      assert.deepStrictEqual(asked, ['none', 'a'])
      assert.isTrue(Array.contains(yield* Ref.get(t.calls), 'lane 2 b'))
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('says that a line waits because it conflicts with the batch it would gate on top of', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      const release = yield* Deferred.make<void>()
      const consumer = yield* t.consumer({
        lineFiles: () => Effect.succeed(Option.some('shared.ts')),
        next: (_lander, exclude) =>
          Effect.gen(function* () {
            const rows = Array.filter(yield* t.ledger.latest, row => row.state === 'queued')
            if (Option.isNone(exclude)) return rows[0] === undefined ? '' : `selected\n${String(rows[0].seq)}:${rows[0].branch}\n`
            const fits = Array.findFirst(rows, row => row.branch === 'c')

            return Option.match(fits, { onNone: () => '', onSome: row => `selected\n${String(row.seq)}:c\nclash b a\n` })
          }).pipe(Effect.orDie),
        stackable: () => Effect.succeed(true),
        chooseSecond: (_seq, _branch, exclude) => Effect.succeed(exclude.includes('m1') ? Option.some('cachy') : Option.none()),
        lane: (lane, _lander, _mode, lines) =>
          Effect.gen(function* () {
            if (lines[0]?.branch === 'a') {
              yield* t.ledger.enqueue('b', 'me')
              yield* t.ledger.enqueue('c', 'me')
              yield* Deferred.await(release)
            }
            if (lane === 2) yield* Deferred.succeed(release, undefined)
            yield* Effect.forEach(lines, line => t.ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
          }).pipe(Effect.orDie),
      })
      yield* consumer.run()
      const waits = Array.filter(yield* t.details('b'), detail => detail.startsWith('queued waits'))
      assert.isTrue(Array.contains(waits, 'queued waits for lane 1: shares shared.ts with its batch; merge conflict with a'), waits.join(' | '))
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('never gives the first lane the lander a second lane still gates on', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const asked = yield* Ref.make<ReadonlyArray<string>>([])
      const consumer = yield* t.consumer({
        next: (_lander, exclude) =>
          Effect.gen(function* () {
            const rows = Array.filter(yield* t.ledger.latest, row => row.state === 'queued')
            if (Option.isNone(exclude)) return rows[0] === undefined ? '' : `selected\n${String(rows[0].seq)}:${rows[0].branch}\n`
            const files = yield* t.fs.readFileString(exclude.value.file)
            const left = Array.filter(rows, row => !files.includes(`${row.branch}.ts`))

            return Array.isReadonlyArrayEmpty(left) ? '' : `selected\n${left.map(row => `${String(row.seq)}:${row.branch}`).join('\n')}\n`
          }).pipe(Effect.orDie),
        chooseFirst: (_seq, branch, _affinity, exclude) =>
          Effect.gen(function* () {
            yield* Ref.update(asked, list => [...list, `${branch} [${exclude.join(' ')}]`])
            if (branch === 'c') yield* Deferred.succeed(release, undefined)

            return Option.some({ lander: exclude.includes('cachy') ? 'm1' : 'cachy', driftOk: true })
          }),
        chooseSecond: (_seq, _branch, exclude) => Effect.succeed(Option.some(exclude.includes('cachy') ? 'm1' : 'cachy')),
        lane: (lane, lander, _mode, lines) =>
          Effect.gen(function* () {
            yield* t.note(`lane ${String(lane)} ${lander} ${lines.map(line => line.branch).join(',')}`)
            if (lines[0]?.branch === 'a') {
              yield* t.ledger.enqueue('b', 'me')
              yield* Deferred.await(started)
              yield* t.ledger.enqueue('c', 'me')
            }
            if (lines[0]?.branch === 'b') {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
            }
            yield* Effect.forEach(lines, line => t.ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
          }).pipe(Effect.orDie),
      })
      yield* consumer.run()
      // `a` gates on cachy, `b` on m1 in lane 2; `a` ends first, and `c` must not join `b` on m1.
      assert.deepStrictEqual(yield* Ref.get(asked), ['a []', 'c [m1]'])
      assert.deepStrictEqual(
        Array.filter(yield* Ref.get(t.calls), line => line.startsWith('lane ')),
        ['lane 1 cachy a', 'lane 2 m1 b', 'lane 1 cachy c'],
      )
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('keeps one lane when the first lander runs a stale land-git.sh or no other lander answers', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      const seconds = yield* Ref.make(0)
      const release = yield* Deferred.make<void>()
      const consumer = yield* t.consumer({
        chooseFirst: () => Effect.succeed(Option.some({ lander: 'm1', driftOk: false })),
        chooseSecond: () =>
          Effect.as(
            Ref.update(seconds, n => n + 1),
            Option.some('cachy'),
          ),
        lane: (_lane, _lander, _mode, lines) =>
          Effect.gen(function* () {
            yield* t.ledger.enqueue('b', 'me')
            yield* Effect.forEach(lines, line => t.ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
            yield* Deferred.succeed(release, undefined)
          }).pipe(Effect.orDie),
      })
      yield* consumer.run()
      yield* Deferred.await(release)
      assert.strictEqual(yield* Ref.get(seconds), 0)
      // `b` went to lane 1 after `a`, never to a second lane.
      assert.deepStrictEqual((yield* t.details('b'))[1], 'running batch of 1 on m1 (lane 1) mode=selected')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('keeps draining after the queue empties, so a line enqueued later still lands', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      const started = yield* Deferred.make<void>()
      const landed = yield* Deferred.make<void>()
      let turns = 0
      const consumer = yield* t.consumer(
        {
          tick: Effect.gen(function* () {
            turns += 1
            if (turns === 1) yield* Deferred.succeed(started, undefined).pipe(Effect.ignore)
          }),
          lane: (_lane, lander, _mode, lines) =>
            Effect.gen(function* () {
              yield* t.note(`lane 1 ${lander}`)
              yield* Effect.forEach(lines, line => t.ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
              yield* Deferred.succeed(landed, undefined).pipe(Effect.ignore)
            }).pipe(Effect.orDie),
        },
        2,
        false,
      )
      yield* Effect.forkScoped(consumer.run())
      yield* Deferred.await(started)
      // The queue was empty when the consumer's first turn ran; the line arrives after it.
      yield* t.ledger.enqueue('a', 'me')
      const answered = yield* Deferred.await(landed).pipe(Effect.timeoutOption(Duration.seconds(5)))
      assert.isTrue(Option.isSome(answered))
      assert.deepStrictEqual((yield* t.details('a')).slice(1), ['running batch of 1 on m1 (lane 1) mode=selected', 'pushed abc'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('re-takes a lease that went missing while this consumer still runs', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      const lock = t.path.join(t.directory, 'consumer.lock')
      const owner = t.path.join(lock, 'owner')
      const retaken = yield* Deferred.make<void>()
      const seen = yield* Ref.make('')
      let turns = 0
      const consumer = yield* t.consumer({
        // A consumer that believed it lost the lease removed the lock and exited; this one still runs.
        tick: Effect.gen(function* () {
          turns += 1
          yield* t.note('tick')
          if (turns === 1) yield* t.fs.remove(lock, { recursive: true })
          if (turns === 2) {
            yield* Ref.set(seen, yield* t.fs.readFileString(owner).pipe(Effect.orElseSucceed(() => 'none')))
            yield* Deferred.succeed(retaken, undefined)
          }
        }).pipe(Effect.orDie),
        lane: (_lane, lander, _mode, lines) =>
          Effect.gen(function* () {
            yield* t.note(`lane 1 ${lander}`)
            yield* Deferred.await(retaken)
            yield* Effect.forEach(lines, line => t.ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
          }).pipe(Effect.orDie),
      })
      yield* consumer.run()
      assert.match((yield* Ref.get(seen)).trim(), /^777 here \d+ landq run$/u)
      const logs = Array.filter(yield* Ref.get(t.calls), line => line.startsWith('log ') && line.includes('re-took its lease'))
      assert.strictEqual(logs.length, 1)
      assert.isFalse(yield* t.fs.exists(lock))
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('leaves a newer consumer’s lock alone when another consumer takes the lease', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      const owner = t.path.join(t.directory, 'consumer.lock', 'owner')
      let taken = false
      const consumer = yield* t.consumer({
        // The next turn finds consumer.lock naming a newer consumer.
        tick: Effect.gen(function* () {
          yield* t.note('tick')
          if (taken) return
          taken = true
          yield* t.fs.writeFileString(owner, '999 other 0 landq run\n')
        }).pipe(Effect.orDie),
      })
      yield* consumer.run()
      assert.strictEqual(yield* t.fs.readFileString(owner), '999 other 0 landq run\n')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('moves its checkout once both lanes are idle, starting no batch meanwhile, and hands over', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const moved = yield* Ref.make<ReadonlyArray<string>>([])
      const latest = (branch: string) => Effect.map(t.ledger.latest, rows => rows.find(row => row.branch === branch)?.state ?? 'none')
      const consumer = yield* t.consumer(
        {
          next: (_lander, exclude) =>
            Effect.gen(function* () {
              const rows = Array.filter(yield* t.ledger.latest, row => row.state === 'queued')
              const left = Option.isNone(exclude) ? rows.slice(0, 1) : Array.filter(rows, row => row.branch === 'b')

              return Array.isReadonlyArrayEmpty(left) ? '' : `selected\n${left.map(row => `${String(row.seq)}:${row.branch}`).join('\n')}\n`
            }).pipe(Effect.orDie),
          chooseFirst: () => Effect.succeed(Option.some({ lander: 'cachy', driftOk: true })),
          chooseSecond: () => Effect.succeed(Option.some('m1')),
          lane: (lane, lander, _mode, lines) =>
            Effect.gen(function* () {
              yield* t.note(`lane ${String(lane)} ${lander} ${lines.map(line => line.branch).join(',')}`)
              if (lines[0]?.branch === 'a') {
                yield* t.ledger.enqueue('b', 'me')
                yield* Deferred.await(started)
                yield* t.ledger.enqueue('c', 'me')
              }
              if (lines[0]?.branch === 'b') {
                yield* Deferred.succeed(started, undefined)
                yield* Deferred.await(release)
              }
              yield* Effect.forEach(lines, line => t.ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
            }).pipe(Effect.orDie),
        },
        2,
        true,
        Option.some({
          // main moves while `b` gates in lane 2: `c` waits for it, then the checkout moves.
          behind: Effect.gen(function* () {
            if ((yield* latest('c')) !== 'queued') return Option.none()
            yield* Deferred.succeed(release, undefined)

            return Option.some(behindMain)
          }).pipe(Effect.orDie),
          moveTo: move =>
            Effect.gen(function* () {
              const state = yield* latest('b')
              yield* Ref.update(moved, list => [...list, `${move.to.slice(0, 4)} after b ${state}`])

              return Option.none()
            }).pipe(Effect.orDie),
        }),
      )
      yield* consumer.run()
      assert.deepStrictEqual(
        Array.filter(yield* Ref.get(t.calls), line => line.startsWith('lane ')),
        ['lane 1 cachy a', 'lane 2 m1 b'],
      )
      assert.deepStrictEqual(yield* Ref.get(moved), ['bbbb after b pushed'])
      assert.deepStrictEqual(yield* consumer.handover, Option.some(behindMain))
      assert.deepStrictEqual(yield* t.details('c'), ['queued by=me', 'queued the queue updates itself: waits for lane 2'])
      assert.deepStrictEqual(yield* t.notes('c'), [
        'consumer re-exec: its checkout moved aaaaaaaaaaaa -> bbbbbbbbbbbb (main@origin); a fresh consumer takes the lease',
      ])
      assert.isFalse(yield* t.fs.exists(t.path.join(t.directory, 'consumer.lock')))
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('keeps landing on its checkout when the move fails, and drains for that main sha only once', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      const tries = yield* Ref.make(0)
      const consumer = yield* t.consumer(
        {},
        2,
        true,
        Option.some({
          behind: Effect.succeed(Option.some(behindMain)),
          moveTo: () =>
            Effect.as(
              Ref.update(tries, n => n + 1),
              Option.some('its working copy has changes: left as it is'),
            ),
        }),
      )
      yield* consumer.run()
      assert.strictEqual(yield* Ref.get(tries), 1)
      assert.deepStrictEqual(yield* consumer.handover, Option.none())
      assert.deepStrictEqual(yield* t.details('a'), ['queued by=me', 'running batch of 1 on m1 (lane 1) mode=selected', 'pushed abc'])
      assert.isTrue((yield* Ref.get(t.calls)).includes('log WARNING self-update to bbbbbbbbbbbb skipped: its working copy has changes: left as it is'))
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  describe('while main changed only files the queue imports from other packages', () => {
    /** `a` in lane 1 and `b` in lane 2, whose gate ends once `c` and `d` landed, or at the drain; the checkout is behind from `c` on. */
    const lanesGoOn = (limit: number) =>
      Effect.gen(function* () {
        const t = yield* fixture
        yield* t.ledger.enqueue('a', 'me')
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const state = (branch: string) => Effect.map(t.ledger.latest, rows => rows.find(row => row.branch === branch)?.state ?? 'none')
        const consumer = yield* t.consumer(
          {
            next: (_lander, exclude) =>
              Effect.gen(function* () {
                const rows = Array.filter(yield* t.ledger.latest, row => row.state === 'queued')
                const left = Option.isNone(exclude) ? rows.slice(0, 1) : Array.filter(rows, row => row.branch === 'b')

                return Array.isReadonlyArrayEmpty(left) ? '' : `selected\n${left.map(row => `${String(row.seq)}:${row.branch}`).join('\n')}\n`
              }).pipe(Effect.orDie),
            chooseFirst: () => Effect.succeed(Option.some({ lander: 'cachy', driftOk: true })),
            chooseSecond: () => Effect.succeed(Option.some('m1')),
            lane: (lane, _lander, _mode, lines) =>
              Effect.gen(function* () {
                yield* t.note(`lane ${String(lane)} ${lines.map(line => line.branch).join(',')}`)
                if (lines[0]?.branch === 'a') {
                  yield* t.ledger.enqueue('b', 'me')
                  yield* Deferred.await(started)
                  yield* t.ledger.enqueue('c', 'me')
                  yield* t.ledger.enqueue('d', 'me')
                }
                if (lines[0]?.branch === 'b') {
                  yield* Deferred.succeed(started, undefined)
                  yield* Deferred.await(release)
                }
                yield* Effect.forEach(lines, line => t.ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
                if (lines[0]?.branch === 'd') yield* Deferred.succeed(release, undefined)
              }).pipe(Effect.orDie),
            log: text => Effect.andThen(t.note(`log ${text}`), text.includes('no new batch until') ? Deferred.succeed(release, undefined) : Effect.void),
          },
          2,
          true,
          Option.some({
            limit,
            behind: Effect.gen(function* () {
              return (yield* state('c')) === 'none' ? Option.none() : Option.some({ ...behindMain, drain: false, changed: 'packages/kernel/src/hints.ts' })
            }).pipe(Effect.orDie),
            moveTo: () =>
              Effect.gen(function* () {
                yield* t.note(`moved with b ${yield* state('b')}`)

                return Option.none()
              }).pipe(Effect.orDie),
          }),
        )
        yield* consumer.run()
        const calls = yield* Ref.get(t.calls)

        return {
          t,
          consumer,
          turns: Array.filter(calls, call => /^(?:lane|moved) /u.test(call)),
          logs: Array.filter(calls, call => call.includes('no new batch until')),
        }
      })

    it.live('keeps giving out batches and moves once, when both lanes are idle', () =>
      Effect.gen(function* () {
        const { t, consumer, turns, logs } = yield* lanesGoOn(7200)
        assert.deepStrictEqual(turns, ['lane 1 a', 'lane 2 b', 'lane 1 c', 'lane 1 d', 'moved with b pushed'])
        assert.deepStrictEqual(logs, [])
        assert.isTrue(Option.isSome(yield* consumer.handover))
        assert.isFalse((yield* t.details('d')).some(detail => detail.includes('updates itself')))
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )

    it.live('holds new batches back once the update waited its limit', () =>
      Effect.gen(function* () {
        const { turns, logs } = yield* lanesGoOn(0)
        assert.deepStrictEqual(turns, ['lane 1 a', 'lane 2 b', 'moved with b pushed'])
        assert.strictEqual(logs.length, 1)
        assert.include(logs[0], 'packages/kernel/src/hints.ts')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )
  })

  it.live('takes the word about an update back from a waiting line once the update is over', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      yield* t.ledger.append(1, 'a', 'queued', 'the queue updates itself: waits for lane 2')
      const consumer = yield* t.consumer({})
      yield* consumer.run()
      assert.deepStrictEqual((yield* t.details('a')).slice(1, 3), ['queued the queue updates itself: waits for lane 2', 'queued waits its turn'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  describe('after a handover', () => {
    const handedOver = (ownerAlive: ConsumerPorts['ownerAlive']) =>
      Effect.gen(function* () {
        const t = yield* fixture
        yield* t.ledger.enqueue('a', 'me')
        const consumer = yield* t.consumer(
          { ownerAlive },
          2,
          true,
          Option.some({
            behind: Effect.succeed(Option.some(behindMain)),
            moveTo: () => Effect.succeed(Option.none()),
          }),
        )
        yield* consumer.run()
        const succeed = (pid: string) =>
          Effect.gen(function* () {
            yield* t.fs.makeDirectory(t.path.join(t.directory, 'consumer.lock'))
            yield* t.fs.writeFileString(t.path.join(t.directory, 'consumer.lock', 'owner'), `${pid} here 0 landq run\n`)
          }).pipe(Effect.orDie)
        const logs = Effect.map(Ref.get(t.calls), calls =>
          Array.filter(calls, call => call.includes('consumer handover')).map(call => call.replace(/=== \S+ \S+ /u, '')),
        )

        return { t, consumer, succeed, logs }
      })

    it.live('records the successor that took the lease and still runs at the end of the watch', () =>
      Effect.gen(function* () {
        const h = yield* handedOver(owner => Effect.succeed(owner.startsWith('888 ')))
        yield* h.succeed('888')
        const watched = yield* h.consumer.watchSuccessor(1)
        assert.deepStrictEqual(watched, { successor: Option.some('888'), alive: true })
        const detail = 'consumer handover: successor pid 888 took the lease after 0 s; alive at +1 s'
        assert.deepStrictEqual(yield* h.t.details('a'), ['queued by=me'])
        assert.deepStrictEqual(yield* h.t.notes('a'), [
          'consumer re-exec: its checkout moved aaaaaaaaaaaa -> bbbbbbbbbbbb (main@origin); a fresh consumer takes the lease',
          detail,
        ])
        assert.deepStrictEqual(yield* h.logs, [`log ${detail}`])
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )

    it.live('warns when the successor took the lease but is gone at the end of the watch, keeping the line’s state', () =>
      Effect.gen(function* () {
        const h = yield* handedOver(() => Effect.succeed(false))
        yield* h.succeed('888')
        const [row] = yield* h.t.ledger.latest
        if (row !== undefined) yield* h.t.ledger.append(row.seq, row.branch, 'running', 'batch of 1 on m1 (lane 1) mode=selected')
        assert.deepStrictEqual(yield* h.consumer.watchSuccessor(1), { successor: Option.some('888'), alive: false })
        assert.deepStrictEqual((yield* h.t.details('a')).at(-1), 'running batch of 1 on m1 (lane 1) mode=selected')
        assert.deepStrictEqual(
          (yield* h.t.notes('a')).at(-1),
          'WARNING consumer handover: successor pid 888 took the lease after 0 s; gone at +1 s; start one with bash landq.sh run',
        )
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )

    it.live('leaves a refused line with one refusal when the handover note lands after it', () =>
      Effect.gen(function* () {
        const h = yield* handedOver(owner => Effect.succeed(owner.startsWith('888 ')))
        yield* h.succeed('888')
        const [row] = yield* h.t.ledger.latest
        if (row !== undefined) yield* h.t.ledger.append(row.seq, row.branch, 'refused', 'NOT_PUSHED gate=tests reds=tests')
        yield* h.consumer.watchSuccessor(1)
        const refusals = Array.filter(yield* h.t.ledger.rows, event => event.branch === 'a' && event.state === 'refused')
        assert.deepStrictEqual(
          Array.map(refusals, event => event.detail),
          ['NOT_PUSHED gate=tests reds=tests'],
        )
        assert.deepStrictEqual(
          Array.map(yield* h.t.ledger.latest, event => `${event.state} ${event.detail}`),
          ['refused NOT_PUSHED gate=tests reds=tests'],
        )
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )

    it.live('counts a successor that handed the lease on to a live consumer as alive', () =>
      Effect.gen(function* () {
        const h = yield* handedOver(owner => Effect.succeed(owner.startsWith('999 ')))
        yield* h.succeed('888')
        const handOn = h.t.fs.writeFileString(h.t.path.join(h.t.directory, 'consumer.lock', 'owner'), '999 here 0 landq run\n').pipe(Effect.orDie)
        yield* Effect.forkScoped(Effect.delay(handOn, Duration.millis(200)))
        assert.deepStrictEqual(yield* h.consumer.watchSuccessor(1), { successor: Option.some('888'), alive: true })
        assert.deepStrictEqual(yield* h.logs, ['log consumer handover: successor pid 888 took the lease after 0 s; handed it on to pid 999, alive at +1 s'])
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )

    it.live('warns when no successor took the lease within the watch', () =>
      Effect.gen(function* () {
        const h = yield* handedOver(() => Effect.succeed(true))
        assert.deepStrictEqual(yield* h.consumer.watchSuccessor(1), { successor: Option.none(), alive: false })
        assert.deepStrictEqual(yield* h.logs, ['log WARNING consumer handover: no successor took the lease within +1 s; start one with bash landq.sh run'])
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )
  })

  describe('run with its handover', () => {
    const handoverOnce = (t: Effect.Success<typeof fixture>, ownerAlive: ConsumerPorts['ownerAlive']) =>
      Effect.gen(function* () {
        const reads = yield* Ref.make(0)
        const said = yield* Ref.make<ReadonlyArray<string>>([])
        // The checkout is behind once: after the move it sits on main@origin, as the real one does.
        const behind = Effect.map(
          Ref.getAndUpdate(reads, n => n + 1),
          n => (n === 0 ? Option.some(behindMain) : Option.none()),
        )
        const make = t.consumer({ ownerAlive }, 2, true, Option.some({ behind, moveTo: () => Effect.succeed(Option.none()) }))
        const run = (launch: Effect.Effect<void>) => runConsumer({ make, launch, watchSeconds: 1, say: text => Ref.update(said, list => [...list, text]) })

        return { run, said }
      })

    it.live('keeps consuming when the launch left no live consumer, so the queue still lands', () =>
      Effect.gen(function* () {
        const t = yield* fixture
        yield* t.ledger.enqueue('a', 'me')
        const h = yield* handoverOnce(t, () => Effect.succeed(false))
        yield* h.run(Effect.void)
        assert.strictEqual((yield* t.details('a')).at(-1), 'pushed abc')
        assert.deepStrictEqual(yield* Ref.get(h.said), [
          'landq: checkout moved to bbbbbbbbbbbb; starting a fresh consumer on it',
          'landq: no live consumer took over; this one keeps consuming',
        ])
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )

    it.live('ends once a live successor holds the lease, leaving the queue to it', () =>
      Effect.gen(function* () {
        const t = yield* fixture
        yield* t.ledger.enqueue('a', 'me')
        const h = yield* handoverOnce(t, owner => Effect.succeed(owner.startsWith('888 ')))
        const successor = Effect.gen(function* () {
          yield* t.fs.makeDirectory(t.path.join(t.directory, 'consumer.lock'))
          yield* t.fs.writeFileString(t.path.join(t.directory, 'consumer.lock', 'owner'), '888 here 0 landq run\n')
        }).pipe(Effect.orDie)
        yield* h.run(successor)
        assert.strictEqual((yield* t.details('a')).at(-1)?.split(' ')[0], 'queued')
        assert.deepStrictEqual(yield* Ref.get(h.said), ['landq: checkout moved to bbbbbbbbbbbb; starting a fresh consumer on it'])
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )
  })
})
