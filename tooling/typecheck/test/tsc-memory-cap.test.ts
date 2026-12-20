import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * TypeScript 7's `tsc` is a Go binary with no heap bound of its own: the editor's language server (the
 * `typescriptteam.native-preview` extension on the workspace's `typescript`) grew one to 18 GB+ on 2026-12-20. Every
 * path in this repository that starts it sets `GOMEMLIMIT`.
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
  it.effect('every package script that runs tsc sets GOMEMLIMIT', () =>
    Effect.gen(function* () {
      const manifest = yield* readJson(Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) }), 'package.json')
      const tscScripts = Object.entries(manifest.scripts).filter(([, command]) => runsTsc(command))
      assert.isNotEmpty(tscScripts, 'typecheck:tsc is the reference run')
      for (const [name, command] of tscScripts) assert.match(command, /\bGOMEMLIMIT=\d+[KMGT]iB\b/, name)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('the editor language server on the workspace TypeScript gets a memory limit', () =>
    Effect.gen(function* () {
      const settings = yield* readJson(Schema.Struct({ 'js/ts.server.goMemLimit': Schema.String }), '.vscode/settings.json')
      assert.match(settings['js/ts.server.goMemLimit'], /^\d+[KMGT]iB$/)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
