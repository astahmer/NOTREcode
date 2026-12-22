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

        yield* fs.writeFileString(path.join(coreSources, 'saved.ts'), 'export const core = 1\n')
        yield* fs.writeFileString(path.join(webSources, 'saved.ts'), 'export const web = 1\n')
        const readRecord = fs.readFileString(record).pipe(Effect.orElseSucceed(() => ''))
        const bothChecked = Effect.map(readRecord, text => text.includes('packages/runtime') && text.includes('apps/web'))
        // The watcher spawns the real checker on two directories; 224 ms idle here, but the 10 s wait fired on the loaded
        // fleet while the test has 30 s, so the wait shares that budget instead of asserting an empty record early.
        yield* Effect.repeat(bothChecked, { schedule: Schedule.spaced('50 millis'), until: done => done }).pipe(Effect.timeoutOption('25 seconds'))
        const recorded = yield* readRecord
        assert.include(recorded, 'packages/runtime', `the core package was checked: ${recorded}`)
        assert.include(recorded, 'apps/web', `the web package was checked: ${recorded}`)
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})
