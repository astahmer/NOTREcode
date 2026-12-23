import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { runCliIn, runMainIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * What one in-process CLI call pays, split by phase: `--version` (Node + module graph + CLI parse only), a call on a
 * fresh scratch home (boot, migrations, seed and command - what a test pays today), the same call on a home a previous
 * boot migrated, the same with no built-in entries (no plugin load), the binary's own entry, and a copy of a migrated
 * home (fix 4's per-test cost). Run from the repository root, one worker:
 *
 *   pnpm exec vitest run --config verification/bench/unit-speed/boot/vitest.config.ts
 */
const iterations = 7
const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] ?? 0
}
const report = (name: string, samples: ReadonlyArray<number>) =>
  console.log(`${name.padEnd(14)} median ${median(samples).toFixed(0)} ms  (${samples.map(sample => sample.toFixed(0)).join(', ')})`)

const callIn = (args: ReadonlyArray<string>, builtins?: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const invocation = builtins === undefined ? { home: dirs.home, project: dirs.project, args } : { home: dirs.home, project: dirs.project, args, builtins }
    const start = performance.now()
    const result = yield* runCliIn(invocation)

    return { ms: performance.now() - start, ok: result.success }
  }).pipe(Effect.scoped)

describe('what one in-process CLI call pays', () => {
  it.live(
    'splits the call into startup, boot, migrations and the command',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path

        const startup: Array<number> = []
        for (let index = 0; index < iterations; index++) startup.push((yield* callIn(['--version'])).ms)
        report('startup', startup)

        const fresh: Array<number> = []
        let failed = 0
        for (let index = 0; index < iterations; index++) {
          const result = yield* callIn(['status', '--json'])
          if (!result.ok) failed += 1
          fresh.push(result.ms)
        }
        report('fresh-call', fresh)
        if (failed > 0) console.log(`  ${String(failed)} fresh status calls failed`)

        const migrated = yield* Effect.gen(function* () {
          const dirs = yield* scratch
          const samples: Array<number> = []
          for (let index = 0; index < iterations; index++) {
            const start = performance.now()
            const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['status', '--json'] })
            if (!result.success) failed += 1
            samples.push(performance.now() - start)
          }

          return samples
        }).pipe(Effect.scoped)
        report('migrated-call', migrated)

        // narrow: a realistic per-file boot set (the one apps/cli/test/remote-plugins.test.ts already pins), so the
        // full-vs-narrow difference is the saving a per-file boot set could buy.
        const narrow = yield* Effect.gen(function* () {
          const dirs = yield* scratch
          const samples: Array<number> = []
          for (let index = 0; index < iterations; index++) {
            const start = performance.now()
            const result = yield* runCliIn({
              home: dirs.home,
              project: dirs.project,
              args: ['status', '--json'],
              builtins: ['threads', 'runs', 'mcp', 'tracing', 'plugin-manager'],
            })
            if (!result.success) failed += 1
            samples.push(performance.now() - start)
          }

          return samples
        }).pipe(Effect.scoped)
        report('narrow-call', narrow)

        const bare = yield* Effect.gen(function* () {
          const dirs = yield* scratch
          const samples: Array<number> = []
          for (let index = 0; index < iterations; index++) {
            const start = performance.now()
            const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['status', '--json'], builtins: [] })
            if (!result.success) failed += 1
            samples.push(performance.now() - start)
          }

          return samples
        }).pipe(Effect.scoped)
        report('bare-call', bare)

        const viaMain = yield* Effect.gen(function* () {
          const samples: Array<number> = []
          for (let index = 0; index < iterations; index++) {
            const dirs = yield* scratch
            const start = performance.now()
            yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['status', '--json'] })
            samples.push(performance.now() - start)
          }

          return samples
        }).pipe(Effect.scoped)
        report('runMain-call', viaMain)

        const copies = yield* Effect.gen(function* () {
          const dirs = yield* scratch
          yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['status', '--json'] })
          const samples: Array<number> = []
          for (let index = 0; index < iterations; index++) {
            const target = path.join(dirs.root, `copy-${String(index)}`)
            const start = performance.now()
            yield* fs.copy(dirs.home, target)
            samples.push(performance.now() - start)
            yield* fs.remove(target, { recursive: true, force: true })
          }

          return samples
        }).pipe(Effect.scoped)
        report('copy-home', copies)
        console.log(`  (${String(failed)} failed calls in total)`)
      }).pipe(Effect.provide(NodeServices.layer)),
    300_000,
  )
})
