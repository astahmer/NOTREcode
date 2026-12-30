import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeProjectScriptsPlugin } from '@notrecode/project-scripts'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { projectScriptsList, projectScriptsRun } from '../src/contracts.ts'
import type { ProjectScriptsOptions } from '../src/settings.ts'

/**
 * A project's t3.json as a second source of project actions: real files in a scratch directory, read only when the
 * t3json source is on and the runtime trusts the project.
 */

const runtimeInfo = defineOperation({
  id: 'runtime.info',
  kind: 'query',
  input: Schema.Struct({}),
  output: Schema.Struct({
    project: Schema.NullOr(Schema.String),
    trust: Schema.NullOr(Schema.Struct({ status: Schema.String })),
  }),
})

const runtimeInfoPlugin = (project: string | null, trust: string | null) =>
  definePlugin({
    id: 'runtime-info-fixture',
    version: '1.0.0',
    operations: [runtimeInfo],
    setup: Effect.succeed([
      contribute(runtimeInfo).impl({
        name: 'fixture',
        strength: 'default',
        run: () => Effect.succeed({ project, trust: trust === null ? null : { status: trust } }),
      }),
    ]),
  })

const kernelWith = (options: ProjectScriptsOptions, where?: { readonly project: string | null; readonly trust: string | null }) =>
  makeKernel(
    where === undefined ? [makeProjectScriptsPlugin(options)] : [makeProjectScriptsPlugin(options), runtimeInfoPlugin(where.project, where.trust)],
  ).pipe(Effect.provide(NodeServices.layer))

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'project-scripts-t3json-' })

  return { dir, write: (text: string) => fs.writeFileString(path.join(dir, 't3.json'), text) }
})

describe("a project's t3.json scripts", () => {
  it.effect("reads a repository's t3.json scripts as project actions when the t3json source is on", () =>
    Effect.gen(function* () {
      const { dir, write } = yield* scratch
      yield* write(
        JSON.stringify({
          $schema: 'https://t3.codes/schema/t3.json',
          iconPath: 'assets/logo.svg',
          scripts: [
            { name: 'Setup', command: 'pnpm install', icon: 'configure', runOnWorktreeCreate: true, async: false },
            { name: 'Dev', command: 'pnpm dev', previewUrl: 'http://localhost:3000', autoOpenPreview: true, stopOnSettle: true },
          ],
        }),
      )
      const kernel = yield* kernelWith(
        { sources: ['notrecode', 't3json'], scripts: [{ id: 'setup', name: 'My setup', command: 'echo own' }] },
        { project: dir, trust: 'trusted' },
      )
      const listed = yield* kernel.invoke(projectScriptsList, {})
      assert.deepStrictEqual(listed.scripts, [
        { id: 'setup', name: 'My setup', command: 'echo own', process: 'script:setup' },
        { id: 'dev', name: 'Dev', command: 'pnpm dev', previewUrl: 'http://localhost:3000', process: 'script:dev' },
      ])
      const missing = yield* kernel.invoke(projectScriptsRun, { id: 'test' }).pipe(Effect.flip)
      assert.strictEqual(missing._tag, 'ScriptNotFound')
      if (missing._tag === 'ScriptNotFound') assert.deepStrictEqual(missing.declared, ['setup', 'dev'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a malformed t3.json with a typed error naming the file and the setting that turns the source off', () =>
    Effect.gen(function* () {
      const { dir, write } = yield* scratch
      const kernel = yield* kernelWith({ sources: ['t3json'] }, { project: dir, trust: 'trusted' })
      yield* write('{ "scripts": [')
      const brokenJson = yield* kernel.invoke(projectScriptsList, {}).pipe(Effect.flip)
      assert.strictEqual(brokenJson._tag, 'T3JsonInvalid')
      if (brokenJson._tag === 'T3JsonInvalid') {
        assert.include(brokenJson.file, 't3.json')
        assert.include(brokenJson.message, 't3.json')
        assert.include(brokenJson.hint, 'notre config set project-scripts.sources notrecode')
      }
      yield* write(JSON.stringify({ scripts: [{ name: 'Dev' }] }))
      const brokenSchema = yield* kernel.invoke(projectScriptsList, {}).pipe(Effect.flip)
      assert.strictEqual(brokenSchema._tag, 'T3JsonInvalid')
      if (brokenSchema._tag === 'T3JsonInvalid') assert.isNotEmpty(brokenSchema.problem)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('ignores t3.json while the t3json source is off', () =>
    Effect.gen(function* () {
      const { dir, write } = yield* scratch
      yield* write(JSON.stringify({ scripts: [{ name: 'Dev', command: 'pnpm dev' }] }))
      const kernel = yield* kernelWith({}, { project: dir, trust: 'trusted' })
      assert.deepStrictEqual((yield* kernel.invoke(projectScriptsList, {})).scripts, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('ignores a t3.json in a project the runtime does not trust', () =>
    Effect.gen(function* () {
      const { dir, write } = yield* scratch
      yield* write(JSON.stringify({ scripts: [{ name: 'Dev', command: 'pnpm dev' }] }))
      const untrusted = yield* kernelWith({ sources: ['t3json'] }, { project: dir, trust: 'untrusted' })
      assert.deepStrictEqual((yield* untrusted.invoke(projectScriptsList, {})).scripts, [])
      const unknown = yield* kernelWith({ sources: ['t3json'] }, { project: dir, trust: null })
      assert.deepStrictEqual((yield* unknown.invoke(projectScriptsList, {})).scripts, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
