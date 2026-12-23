import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Duration, Effect, Option } from 'effect'
import { stderrTailLimit, untilReadyLine } from '../src/lkg/ready-line.ts'
import { scratch } from '@notrecode/cli-testing/scratch'

const node = globalThis.process.execPath
const ready = /^https?:\/\//u

/** Runs `untilReadyLine` on a scratch child script: the probe's deadline is the only clock here, never a sleep. */
const probe = (body: string, timeout: Duration.Input) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const script = dirs.file('child.mjs')
    yield* dirs.writeFile(script, body)
    return yield* untilReadyLine({ command: node, args: [script], cwd: dirs.project, ready, timeout })
  })

describe('untilReadyLine', () => {
  it.live('returns the diagnostic a living child printed instead of a generic timeout', () =>
    Effect.scoped(
      probe("process.stderr.write('fatal: listen EADDRINUSE 127.0.0.1:7340\\n')\nsetInterval(() => {}, 60_000)\n", '2 seconds').pipe(
        Effect.tap(result =>
          Effect.sync(() => {
            assert.isTrue(Option.isNone(result.ready))
            assert.include(result.stderr, 'fatal: listen EADDRINUSE 127.0.0.1:7340')
          }),
        ),
      ),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('keeps the last line of a child that exits before it is ready', () =>
    Effect.scoped(
      probe("process.stderr.write('the lkg store is locked by another notre process\\n')\nprocess.exitCode = 3\n", '2 seconds').pipe(
        Effect.tap(result =>
          Effect.sync(() => {
            assert.isTrue(Option.isNone(result.ready))
            assert.include(result.stderr, 'the lkg store is locked by another notre process')
          }),
        ),
      ),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('reports a ready child as ready with empty stderr', () =>
    Effect.scoped(
      probe(
        "process.stderr.write('warning: binding loopback only\\n')\nprocess.stdout.write('http://127.0.0.1:43117\\n')\nsetInterval(() => {}, 60_000)\n",
        '2 seconds',
      ).pipe(
        Effect.tap(result =>
          Effect.sync(() => {
            assert.deepStrictEqual(result.ready, Option.some('http://127.0.0.1:43117'))
            assert.strictEqual(result.stderr, '')
          }),
        ),
      ),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('keeps the tail of an oversized diagnostic rather than all of it', () =>
    Effect.scoped(
      probe(
        "process.stderr.write('x'.repeat(200_000) + '\\n')\nprocess.stderr.write('fatal: the lkg store is truncated\\n')\nprocess.exitCode = 1\n",
        '2 seconds',
      ).pipe(
        Effect.tap(result =>
          Effect.sync(() => {
            assert.isTrue(Option.isNone(result.ready))
            assert.isAtMost(result.stderr.length, stderrTailLimit)
            assert.isTrue(result.stderr.trimEnd().endsWith('fatal: the lkg store is truncated'))
          }),
        ),
      ),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})
