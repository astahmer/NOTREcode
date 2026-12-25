import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runCoded } from '../../vitest/run-program.ts'
import { servePrograms } from '../../vitest/serve-programs.ts'
import { testRemote } from '../client.ts'

/** The client of every part, here: a Node start loads it for 1.4 s of CPU. It ends as main.ts does, a failure it did not name being 1. */
const serveClient = servePrograms(({ args, cwd, env }) =>
  runCoded(
    testRemote(args).pipe(
      Effect.catchCause(() => Effect.succeed(1)),
      Effect.provide(Layer.merge(NodeCrypto.layerDigest, NodeCrypto.layerSecureRandom)),
    ),
    { args, cwd, env, extendEnv: false },
  ),
)

/** One part of `detached-stub.sh` as a test. It starts some hundred short shell processes, so a loaded host gets 30 s for it. */
export const stubPart = (part: string, checks: number, limitMs = 30_000) =>
  it.effect(
    `${part}: ${String(checks)} checks of the stub`,
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const port = yield* serveClient
        const handle = yield* spawner.spawn(
          ChildProcess.make('bash', [new URL('./detached-stub.sh', import.meta.url).pathname, part], {
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
            env: { DETACHED_SERVED: String(port) },
            extendEnv: true,
          }),
        )
        const [code, stdout, stderr] = yield* Effect.all(
          [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
          { concurrency: 'unbounded' },
        )
        assert.strictEqual(Number(code), 0, `${stdout}\n${stderr}`)
        assert.include(stdout, `pass=${String(checks)} fail=0`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    limitMs,
  )

// These get 60 s: over three runs on m1 at load 50 to 60 (2026-12-23) each took 26 to 32 s at least once and five were cut at
// 30 s, while another run of the same code there was green. On cachyos at load 17 the longest takes 15 s.
// `newest` took 22 s on the Mac with three more checks (2026-12-24). On m1 at load 33 `preflight-red`, `record` and `nightly` were cut
// at 30 s that day; on the Mac at load 15 they take 13 to 14 s.
// `killed` and `orphans` start a second stub inside theirs: 15 s on the Mac at load 20, cut at 30 s at load 40 (2026-12-24).
const slow = new Set([
  'killed',
  'orphans',
  'preflight-red',
  'record',
  'nightly',
  'verdict',
  'gate',
  'seat',
  'fenced',
  'crawls',
  'alone',
  'short',
  'once',
  'slowed',
  'leaves',
  'restart',
  'modules',
  'order',
  'places',
  'strangers',
  'limit',
  'batch',
  'newer',
  'landing',
  'urgent',
  'hosts',
  'moves',
  'silent',
  'memory',
  'full',
  'heavy',
  'outlives',
  'verbs',
  'preflight',
  'newest',
  'preflight-small',
  'one-tree',
])

/**
 * A file's parts, two at a time: two concurrent rows, each with its parts in turn, so list them in the order that keeps the rows
 * about as long. More at once made parts outlast their limit on a loaded host. Concurrent blocks of two parts do not do it: vitest
 * runs neighbouring concurrent blocks together (its `maxConcurrency`). A file over 90 s is left out of every landing gate, so the
 * parts are in three: `detached`, `detached-queue` and `detached-gate`; those about processes are in `detached.system.test.ts`.
 */
export const stubRows = (title: string, parts: Readonly<Record<string, number>>) => {
  for (const row of [0, 1])
    describe.concurrent(`${title}, row ${String(row + 1)} of 2`, () => {
      describe('one part after the other', { concurrent: false }, () => {
        for (const [part, checks] of Object.entries(parts).filter((_, at) => at % 2 === row)) stubPart(part, checks, slow.has(part) ? 60_000 : undefined)
      })
    })
}
