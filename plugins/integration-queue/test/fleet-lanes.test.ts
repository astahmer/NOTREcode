import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, type Scope } from 'effect'
import { LaneRules, makeLandingLanes } from '../src/landing-lanes.ts'
import { LedgerFormat } from '../src/landing-ledger.ts'
import { TestClock } from 'effect/testing'

/**
 * Dispatch, batch composition (integration-queue-step2 S8a): the batch `next_batch_filtered` prints, from a scratch
 * queue folder and a fake lander clone.
 */
const settings = {
  batch: 8,
  batchSeconds: 900,
  scan: 16,
  heavyChanged: 150,
  heavySelected: 1000,
  fullPattern: '^package\\.json$',
  filesTtlSeconds: 600,
  downTtlSeconds: 300,
}

const fixture = (answers: {
  related?: ReadonlyArray<string>
  full?: string
  files?: Record<string, string>
  landers?: ReadonlyArray<string>
  landed?: string
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-lanes-' })
    yield* fs.makeDirectory(path.join(directory, 'probe'))
    yield* fs.makeDirectory(path.join(directory, 'down'))
    yield* fs.writeFileString(path.join(directory, 'probe', 'host-a'), '1|ok\n')
    yield* fs.writeFileString(path.join(directory, 'probe', 'host-a.env'), 'LANDER_CLONE=/clone\n')
    yield* fs.writeFileString(path.join(directory, 'probe', 'local'), '1|ok\n')
    const asked: Array<string> = []
    const lanes = yield* makeLandingLanes({
      directory,
      landers: answers.landers ?? ['host-a'],
      settings,
      transport: {
        run: (host, command) =>
          Effect.sync(() => {
            asked.push(host)
            if (command.includes('merge-base'))
              return Option.some((answers.related ?? []).some(pair => pair.split(' ').every(b => command.includes(`origin/'${b}'`))) ? 'related' : '')
            if (command.includes('for b in')) return Option.some(answers.full ?? '')
            if (command.includes('merge-tree')) return Option.some(answers.landed ?? '')
            const branch = /origin\/main\.\.\.origin\/'([^']+)'/u.exec(command)?.[1] ?? ''
            return Option.fromNullishOr(answers.files?.[branch])
          }),
      },
    })
    const write = (file: string, text: string) => fs.writeFileString(path.join(directory, file), text)

    return { lanes, write, asked, directory, path }
  })

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const none = Option.none<string>()

describe('fleet lanes', () => {
  const noCap = { seconds: new Map<string, number>(), fallbackSeconds: 0, capSeconds: 0 }

  it('ends the prefix at a heavy line and gates a heavy head alone', () => {
    const heavy = new Map([['c', 'toolchain files']])
    assert.strictEqual(LaneRules.batch(['1:a', '2:b', '3:c', '4:d'], heavy, noCap), 'selected\n1:a\n2:b\n')
    assert.strictEqual(LaneRules.batch(['3:c', '4:d'], heavy, noCap), 'alone toolchain files\n3:c\n')
    assert.strictEqual(LaneRules.batch([], heavy, noCap), '')
    assert.deepStrictEqual(
      [...LaneRules.changedLines('a 3 0\nb 200 0\nc 1 1\n')],
      [
        ['a', { changed: 3, toolchain: false }],
        ['b', { changed: 200, toolchain: false }],
        ['c', { changed: 1, toolchain: true }],
      ],
    )
    const records = '{"lines":["a"],"mode":"selected","selectedFiles":1200}\n{"lines":["b","x"],"mode":"full"}\n'
    assert.deepStrictEqual(LaneRules.recorded(records, 'a', 1000), Option.some('an earlier gate selected 1200 files'))
    assert.deepStrictEqual(LaneRules.recorded(records, 'b', 1000), Option.some('an earlier gate ran the whole project'))
    assert.isTrue(Option.isNone(LaneRules.recorded(records, 'x2', 1000)))
    const rows = LedgerFormat.rows(
      '5\t2026-12-13 10:00:00\td\tqueued\trequeued after a timeout in a batch of 6: the next batch takes at most 3\n' +
        '6\t2026-12-13 10:00:00\te\tqueued\trequeued after a timeout in a batch of 2: the next batch takes at most 1\n',
    )
    assert.deepStrictEqual(LaneRules.splitCapped(['1:a', '5:d', '2:b', '3:c', '4:x'], rows), ['1:a', '5:d', '2:b'])
    assert.deepStrictEqual(LaneRules.splitCapped(['6:e', '1:a'], rows), ['6:e'])
    assert.deepStrictEqual(LaneRules.splitCapped(['1:a', '2:b'], rows), ['1:a', '2:b'])
  })

  it('sizes a batch by the gate time its lines last took, one line always going', () => {
    const heavy = new Map<string, string>()
    const seconds = new Map([
      ['a', 300],
      ['b', 300],
      ['c', 300],
      ['d', 300],
    ])
    // 300 + 300 + 300 fits 900 s; the fourth would make 1 200.
    assert.strictEqual(LaneRules.batch(['1:a', '2:b', '3:c', '4:d'], heavy, { seconds, fallbackSeconds: 120, capSeconds: 900 }), 'selected\n1:a\n2:b\n3:c\n')
    // A line with no record counts as the default; a line over the cap alone still goes.
    assert.strictEqual(
      LaneRules.batch(['1:a', '2:b', '3:c', '4:d'], heavy, { seconds: new Map(), fallbackSeconds: 120, capSeconds: 900 }),
      'selected\n1:a\n2:b\n3:c\n4:d\n',
    )
    assert.strictEqual(LaneRules.batch(['9:z', '1:a'], heavy, { seconds: new Map([['z', 4_000]]), fallbackSeconds: 120, capSeconds: 900 }), 'selected\n9:z\n')
    // Every line of a batch shares one gate's fixed cost: 150 + (300 - 150) × 4 = 750 fits 900 s, so all four go.
    assert.strictEqual(
      LaneRules.batch(['1:a', '2:b', '3:c', '4:d'], heavy, { seconds, fallbackSeconds: 120, capSeconds: 900, sharedSeconds: 150 }),
      'selected\n1:a\n2:b\n3:c\n4:d\n',
    )
    const records = '{"lines":["a"],"gateSeconds":217}\n{"lines":["a"],"gateSeconds":64}\n{"lines":["b"],"gateSeconds":88}'
    assert.strictEqual(LaneRules.gateSeconds(records, 'a'), 64)
    assert.strictEqual(LaneRules.gateSeconds(records, 'nothing'), 0)
  })

  it.effect('skips a running or related line, and a line that timed out rides selected in a batch half its last one', () =>
    run(
      Effect.gen(function* () {
        const { lanes, write } = yield* fixture({ related: ['c b'], full: 'a 2 0\nd 1 0\ne 1 0\nh 1 0\n' })
        yield* write('lane1', 'host-a\t100\t2:b\n')
        yield* write(
          'ledger.tsv',
          '5\t2026-12-13 10:00:00\td\thost-failed\tgate over its 900 s budget\n5\t2026-12-13 10:00:00\td\tqueued\trequeued after a timeout in a batch of 4: the next batch takes at most 2\n',
        )
        const text = yield* lanes.next({ queued: ['1:a', '2:b', '3:c', '5:d', '6:e'], lander: none, exclude: none, filesHost: none })
        assert.strictEqual(text, 'selected\n1:a\n5:d\n')
        const head = yield* lanes.next({ queued: ['5:d', '6:e', '9:h'], lander: none, exclude: none, filesHost: none })
        assert.strictEqual(head, 'selected\n5:d\n6:e\n')
        const toolchain = yield* fixture({ full: 'f 1 1\n' })
        assert.strictEqual(
          yield* toolchain.lanes.next({ queued: ['7:f', '8:g'], lander: none, exclude: none, filesHost: none }),
          'alone toolchain files\n7:f\n',
        )
      }),
    ),
  )

  it.effect('the second lane skips a line that shares a file with the running batch, or whose files it cannot read', () =>
    run(
      Effect.gen(function* () {
        const { lanes, write, path, directory } = yield* fixture({ files: { a: 'x.ts', b: 'y.ts' } })
        yield* write('lane1.files', 'x.ts\n')
        const text = yield* lanes.next({
          queued: ['1:a', '2:b', '3:c'],
          lander: none,
          exclude: Option.some(path.join(directory, 'lane1.files')),
          filesHost: Option.some('host-a'),
        })
        assert.strictEqual(text, 'selected\n2:b\n')
      }),
    ),
  )

  it.effect('never asks the local last-resort host and returns nothing for an empty queue', () =>
    run(
      Effect.gen(function* () {
        const { lanes, asked } = yield* fixture({ landers: ['local', 'host-a'], full: '' })
        assert.strictEqual(yield* lanes.next({ queued: ['1:a'], lander: none, exclude: none, filesHost: none }), 'selected\n1:a\n')
        assert.isFalse(asked.includes('local'))
        assert.strictEqual(yield* lanes.next({ queued: [], lander: none, exclude: none, filesHost: none }), '')
      }),
    ),
  )

  it.effect('names the queued lines whose commits main already holds, so 1484 l-hot-default never gates again', () =>
    run(
      Effect.gen(function* () {
        const { lanes } = yield* fixture({ landed: 'l-hot-default\nnot-queued\n' })
        const done = yield* lanes.landed({ queued: ['1484:l-hot-default', '1490:l-cache'], lander: none })
        assert.deepStrictEqual([...done], ['l-hot-default'])
        assert.strictEqual((yield* lanes.landed({ queued: [], lander: none })).size, 0)
      }),
    ),
  )

  it.effect('a down mark past LANDQ_DOWN_TTL no longer holds a lander out: its probe decides, so m1-perso is not skipped all day', () =>
    run(
      Effect.gen(function* () {
        const { lanes, write, asked } = yield* fixture({ landed: 'a\n' })
        yield* TestClock.adjust('10000 seconds')
        yield* write('down/host-a', '9900 ssh 255\n')
        assert.strictEqual((yield* lanes.landed({ queued: ['1:a'], lander: none })).size, 0)
        assert.deepStrictEqual(asked, [])
        yield* TestClock.adjust('1000 seconds')
        assert.deepStrictEqual([...(yield* lanes.landed({ queued: ['2:a'], lander: none }))], ['a'])
        assert.deepStrictEqual(asked, ['host-a'])
      }),
    ),
  )
})
