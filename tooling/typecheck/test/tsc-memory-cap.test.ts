import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * TypeScript 7's `tsc` is a Go binary with no heap bound of its own: the editor's language server (the
 * `typescriptteam.native-preview` extension on the workspace's `typescript`) grew one to 18 GB+ on 2026-12-20. Every
 * path in this repository that starts it sets `GOMEMLIMIT`.
 *
 * `typecheck:tsc` starts tsc from `tooling/typecheck/tsc.ts` since 2026-12-22, because the fleet guard has to refuse the
 * run before the checker starts; the cap moved with it, so the wrapper is read here too.
 */
const root = Effect.map(Path.Path, path => path.resolve(import.meta.dirname, '..', '..', '..'))

const readJson = <S extends Schema.Top>(schema: S, file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const text = yield* fs.readFileString(path.join(yield* root, file))
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text)
  })

const runsTsc = (command: string) => command.split(/[\s;&|]+/).some(word => word === 'tsc' || word.endsWith('/tsc'))

describe('tsc memory cap', () => {
  it.effect('every package script that runs tsc sets GOMEMLIMIT, and so does the wrapper behind typecheck:tsc', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const manifest = yield* readJson(Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) }), 'package.json')
      const tscScripts = Object.entries(manifest.scripts).filter(([, command]) => runsTsc(command))
      for (const [name, command] of tscScripts) assert.match(command, /\bGOMEMLIMIT=\d+[KMGT]iB\b/, name)
      const reference = manifest.scripts['typecheck:tsc'] ?? ''
      assert.include(reference, 'tooling/typecheck/tsc.ts', 'typecheck:tsc is the reference run, behind the fleet guard')
      const wrapper = yield* fs.readFileString(path.join(yield* root, 'tooling/typecheck/tsc.ts'))
      assert.match(wrapper, /\bGOMEMLIMIT\b/, 'the wrapper caps the heap, so a direct run and the script are both bounded')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('the editor language server on the workspace TypeScript gets a memory limit', () =>
    Effect.gen(function* () {
      const settings = yield* readJson(Schema.Struct({ 'js/ts.server.goMemLimit': Schema.String }), '.vscode/settings.json')
      assert.match(settings['js/ts.server.goMemLimit'], /^\d+[KMGT]iB$/)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
