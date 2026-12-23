import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, FileSystem, Path, Schedule } from 'effect'
import { startHotTypecheck, watchHotTypecheck } from '../src/hot-typecheck.ts'

/** One checker process records the package tokens it was asked to check. */
const recorder = (record: string) =>
  ["const fs = process.getBuiltinModule('fs')", `fs.appendFileSync(${JSON.stringify(record)}, \`\${process.argv.slice(2).join(' ')}\\n\`)`, ''].join('\n')

describe('hot type checks of saves outside a built-in plugin package', () => {
  it.live(
    'a save under a core package and under apps/web/src enqueues that package for the checker',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-hot-typecheck-' })
        const record = path.join(root, 'checked.txt')
        yield* fs.makeDirectory(path.join(root, 'tooling', 'typecheck'), { recursive: true })
        yield* fs.writeFileString(path.join(root, 'tooling', 'typecheck', 'main.ts'), recorder(record))
        const coreSources = path.join(root, 'packages', 'runtime', 'src')
        const webSources = path.join(root, 'apps', 'web', 'src')
        for (const directory of [coreSources, webSources]) yield* fs.makeDirectory(directory, { recursive: true })
        const typecheck = yield* startHotTypecheck({ root, report: () => Effect.void, reportHealth: () => Effect.void })
        const armed = yield* Deferred.make<void>()
        let watchersReady = 0
        const onReady = () => {
          watchersReady += 1
          if (watchersReady === 2) Deferred.doneUnsafe(armed, Effect.void)
        }
        yield* watchHotTypecheck({ root, directory: coreSources, typecheck, onReady }).pipe(Effect.forkScoped)
        yield* watchHotTypecheck({ root, directory: webSources, typecheck, onReady }).pipe(Effect.forkScoped)
        yield* Deferred.await(armed)

        const readRecord = fs.readFileString(record).pipe(Effect.orElseSucceed(() => ''))
        const packages = [
          { name: 'packages/runtime', file: path.join(coreSources, 'saved.ts') },
          { name: 'apps/web', file: path.join(webSources, 'saved.ts') },
        ]
        // macOS answers `fs.watch` before FSEvents streams, so a save made right after `armed` may be seen by nobody (CW1 in
        // plans/17-verification-debt.md). The claim is that a save queues its package, not that the first one does: a
        // package nobody recorded yet is saved again, as a person would.
        let saves = 0
        const saveUnrecorded = Effect.gen(function* () {
          const text = yield* readRecord
          const missing = packages.filter(each => !text.includes(each.name))
          saves += 1
          yield* Effect.forEach(missing, each => fs.writeFileString(each.file, `export const save = ${saves}\n`), { discard: true })

          return missing.length === 0
        })
        yield* Effect.repeat(saveUnrecorded, { schedule: Schedule.spaced('1 second'), until: done => done }).pipe(Effect.timeoutOption('25 seconds'))
        const recorded = yield* readRecord
        assert.include(recorded, 'packages/runtime', `the core package was checked: ${recorded}`)
        assert.include(recorded, 'apps/web', `the web package was checked: ${recorded}`)
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})
