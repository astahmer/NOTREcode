/**
 * What the generated command table costs one `notre` invocation, in process: reading the cached manifest (with and without
 * the staleness check) and building the effect/cli tree with and without the generated commands.
 * `NOTRECODE_HOME=<home> NOTRECODE_PROJECT=<dir> node apps/cli/bench/generated-table.ts [runs]` after one `notre --help` there
 * (which writes the manifest). Prints the median and p90 of each step in milliseconds.
 */
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, Stdio } from 'effect'
import { cliTree } from '../src/cli.ts'
import { generatedCommands } from '../src/exposed/commands.ts'
import { generatedFor } from '../src/exposed/load.ts'
import { stdioOutput } from '../src/output.ts'

const bench = Effect.gen(function* () {
  const argv = yield* (yield* Stdio.Stdio).args
  const runs = Number(argv[0] ?? 50)
  const sample = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const samples: Array<number> = []
      // One after another on purpose: each sample is one invocation's worth of work.
      for (let index = 0; index < runs; index++) {
        const start = performance.now()
        yield* effect
        samples.push(performance.now() - start)
      }
      const sorted = samples.toSorted((a, b) => a - b)
      const at = (q: number) => (sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? Number.NaN).toFixed(2)
      yield* Console.log(`${name.padEnd(44)} median ${at(0.5)} ms  p90 ${at(0.9)} ms`)
    })
  const generated = yield* generatedFor.current
  yield* Console.log(`${generated.commands.length} generated commands`)
  yield* sample('manifest read (cached: hand-written command)', generatedFor.args(['threads', 'list']))
  yield* sample('manifest read + staleness check (--help)', generatedFor.args(['--help']))
  yield* sample(
    'tree build, hand-written only',
    Effect.sync(() => cliTree.make(generatedCommands.none)),
  )
  yield* sample(
    'tree build, with generated commands',
    Effect.sync(() => cliTree.make(generated)),
  )
})

NodeRuntime.runMain(bench.pipe(Effect.scoped, Effect.provide(stdioOutput), Effect.provide(NodeServices.layer)))
