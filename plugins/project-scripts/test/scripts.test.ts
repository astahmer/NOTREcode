import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Effect, Schema } from 'effect'
import { projectScriptsList, projectScriptsRun } from '../src/contracts.ts'
import { makeProjectScriptsPlugin } from '@notrecode/project-scripts'
import { ProjectScriptsOptions } from '../src/settings.ts'
import { runProjectScriptCommand, runScriptCommand, scriptsMenu } from '../src/ui-metadata.ts'

/**
 * A project's run actions (additions A4, t3code's project scripts): the scripts its settings declare, each run as one
 * named process. Running one under the real supervisor is `scripts.system.test.ts`; this file needs no process.
 */

const scripts = [
  { id: 'dev', name: 'Dev server', command: 'pnpm dev', previewUrl: 'localhost:5173' },
  { id: 'test', name: 'Tests', command: 'pnpm test' },
]

const kernelWith = (options: ProjectScriptsOptions) => makeKernel([makeProjectScriptsPlugin(options)]).pipe(Effect.provide(NodeServices.layer))

describe('project scripts', () => {
  it.effect('lists what the settings declare, each with the process its run is', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelWith({ scripts })
      const listed = yield* kernel.invoke(projectScriptsList, {})
      assert.deepStrictEqual(listed.scripts, [
        { id: 'dev', name: 'Dev server', command: 'pnpm dev', previewUrl: 'localhost:5173', process: 'script:dev' },
        { id: 'test', name: 'Tests', command: 'pnpm test', process: 'script:test' },
      ])
      assert.deepStrictEqual((yield* (yield* kernelWith({})).invoke(projectScriptsList, {})).scripts, [], 'none until a project declares one')
    }).pipe(Effect.scoped),
  )

  it.effect('refuses a script the project does not declare, naming the ones it does, before any process starts', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelWith({ scripts })
      const missing = yield* kernel.invoke(projectScriptsRun, { id: 'storybook' }).pipe(Effect.flip)
      assert.strictEqual(missing._tag, 'ScriptNotFound')
      if (missing._tag === 'ScriptNotFound') {
        assert.deepStrictEqual(missing.declared, ['dev', 'test'])
        assert.include(missing.hint, 'dev, test')
      }
      const none = yield* (yield* kernelWith({})).invoke(projectScriptsRun, { id: 'dev' }).pipe(Effect.flip)
      if (none._tag === 'ScriptNotFound') assert.include(none.hint, 'notre config set project-scripts.scripts')
    }).pipe(Effect.scoped),
  )

  it('refuses two scripts with one id, and decodes its UI as contributions', () => {
    assert.isTrue(Schema.decodeUnknownResult(ProjectScriptsOptions)({ scripts: [scripts[0], scripts[0]] })._tag === 'Failure')
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(scriptsMenu), scriptsMenu)
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(runScriptCommand), runScriptCommand)
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(runProjectScriptCommand), runProjectScriptCommand)
  })
})
