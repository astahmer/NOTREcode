/**
 * What `machine.editors` pays once its one-minute window ends, on this machine's own `PATH` and app folders: a full
 * detection (a probe per editor per folder) against the folder-mtime key that now decides whether one is needed.
 *
 *   node verification/bench/recompute/editors-detect.ts [runs=20]
 *
 * JSON line, no timing assertion.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Config, Effect } from 'effect'
import { detectEditors, detectionKey } from '../../../plugins/host-open/src/detect.ts'

const runs = Number(process.argv[2] ?? 20)

const median = (values: Array<number>) => values.toSorted((left, right) => left - right)[Math.floor(values.length / 2)] ?? 0

const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const samples: Array<number> = []
    for (let run = 0; run < runs; run++) {
      const start = performance.now()
      yield* effect
      samples.push(performance.now() - start)
    }

    return Math.round(median(samples) * 100) / 100
  })

const program = Effect.gen(function* () {
  const env = { PATH: yield* Config.String('PATH'), HOME: yield* Config.String('HOME') }
  const options = { platform: globalThis.process.platform, env }
  const found = yield* detectEditors(options)
  console.log(
    JSON.stringify({
      platform: options.platform,
      editors: found.length,
      detectMedianMs: yield* timed(detectEditors(options)),
      keyMedianMs: yield* timed(detectionKey(options)),
    }),
  )
}).pipe(Effect.provide(NodeServices.layer))

Effect.runPromise(program)
