/**
 * One save of a helper file that 1, 2 or 10 local plugins import, and one save of a plugin with no helper, under
 * `plugins.imports: 'closure'`: from `writeFileString` to the generation that serves it, watcher and debounce (30 ms)
 * included, and the number of generations that save made.
 *
 *   node verification/bench/hmr/shared-helper.ts [saves=15]
 *
 * The plugins import `effect` and the kernel by file URL, so Vite loads both as their source: about 2 s of every save is
 * that, not the host (README, "One helper file, several local plugins"). Compare runs with each other only.
 *
 * Runs on a scratch directory under the repository's ignored `.tmp`, removed at the end. Prints one JSON line per case.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Console, Effect, FileSystem, Layer, Path, PubSub, Stdio } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { makeKernel } from '../../../packages/kernel/src/kernel.ts'
import { definePlugin } from '../../../packages/kernel/src/plugin.ts'
import { makePluginHost } from '../../../packages/plugin-host/src/index.ts'

const round = (value: number) => Math.round(value * 10) / 10

const stats = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((left, right) => left - right)
  return { medianMs: round(sorted[Math.floor(sorted.length / 2)] ?? 0), minMs: round(sorted[0] ?? 0), maxMs: round(sorted.at(-1) ?? 0) }
}

const nowMillis = Effect.map(Clock.currentTimeNanos, nanos => Number(nanos) / 1e6)

const kernelUrl = import.meta.resolve('../../../packages/kernel/src/plugin.ts')

const effectUrl = import.meta.resolve('effect')

/** `plugins` plugins; with `shared`, all of them import the one helper each save rewrites, else a save rewrites the first. */
const measure = (options: { readonly plugins: number; readonly shared: boolean; readonly saves: number }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const here = path.dirname(yield* path.fromFileUrl(new URL(import.meta.url)))
    const scratch = path.resolve(here, '../../../.tmp/bench-shared-helper')
    yield* fs.makeDirectory(scratch, { recursive: true })
    const root = yield* fs.makeTempDirectory({ directory: scratch })
    yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(root, { recursive: true })))
    const directory = path.join(root, 'plugins')
    yield* fs.makeDirectory(directory, { recursive: true })
    const plugin = (index: number, note: number) =>
      fs.writeFileString(
        path.join(directory, `p${index}.plugin.ts`),
        `import { definePlugin } from '${kernelUrl}'
import { Effect } from '${effectUrl}'
${options.shared ? "import { value } from './shared.ts'" : `const value = ${note}`}
export default definePlugin({ id: 'p${index}', version: '1.0.' + value, setup: Effect.succeed([]) })
`,
      )
    const save = (value: number) =>
      options.shared ? fs.writeFileString(path.join(directory, 'shared.ts'), `export const value = ${value}\n`) : plugin(0, value)
    if (options.shared) yield* save(0)
    yield* Effect.forEach(
      Array.from({ length: options.plugins }, (_, index) => index),
      index => plugin(index, 0),
      { discard: true },
    )

    const base = definePlugin({ id: 'base', version: '1.0.0', setup: Effect.succeed([]) })
    const kernel = yield* makeKernel([base])
    const history = path.join(root, 'history')
    const host = yield* makePluginHost({ kernel, base: [base], sources: [{ name: 'bench', directory }], historyDirectory: history, imports: 'closure' })
    yield* host.reload
    const outcomes = yield* host.subscribe
    yield* Effect.forkScoped(host.watch)

    const samples: Array<number> = []
    const generations: Array<number> = []
    const reloaded: Array<number> = []
    // One save at a time: the next starts when the outcome of the last one arrived. The first two warm the watcher up.
    for (let index = 1; index <= options.saves + 2; index++) {
      const before = (yield* kernel.generation).id
      const started = yield* nowMillis
      yield* save(index)
      let outcome = yield* PubSub.take(outcomes)
      while (outcome._tag === 'Unchanged') outcome = yield* PubSub.take(outcomes)
      const took = (yield* nowMillis) - started
      if (outcome._tag !== 'Reloaded') return yield* Effect.die(new Error(`expected Reloaded, got ${JSON.stringify(outcome)}`))
      if (index <= 2) continue
      samples.push(took)
      generations.push(outcome.generation - before)
      reloaded.push(outcome.changes.changed.length)
    }
    const blobs = (yield* fs.readDirectory(path.join(history, 'blobs'))).length
    yield* Console.log(
      JSON.stringify({
        case: options.shared ? `${options.plugins} on one helper` : `${options.plugins} without a helper`,
        saves: samples.length,
        ...stats(samples),
        generationsPerSave: Math.max(...generations),
        pluginsPerSave: Math.max(...reloaded),
        blobs,
      }),
    )
  }).pipe(Effect.scoped)

const program = Effect.gen(function* () {
  const saves = Number((yield* (yield* Stdio.Stdio).args)[0] ?? '15')
  yield* measure({ plugins: 1, shared: false, saves })
  yield* measure({ plugins: 10, shared: false, saves })
  yield* measure({ plugins: 1, shared: true, saves })
  yield* measure({ plugins: 2, shared: true, saves })
  yield* measure({ plugins: 10, shared: true, saves })
})

await Effect.runPromise(program.pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, Digest.layerWebCrypto))))
