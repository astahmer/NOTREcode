import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeProjectScriptsPlugin } from '@notrecode/project-scripts'
import { type Process, processesStart } from '@notrecode/processes/contracts'
import { Effect, FileSystem, Path, Ref, Schema } from 'effect'
import { projectScriptsList, projectScriptsRun } from '../src/contracts.ts'

/**
 * `projectScripts.list` and `projectScripts.run` on a named project: the New page lists and runs a project's scripts before
 * any thread runs there. Only a registered project is read, and its t3.json only while `trust.status` says that folder is
 * trusted. The supervisor is a fixture that keeps what it was asked to start; a real start is `scripts.system.test.ts`.
 */

const runtimeInfo = defineOperation({
  id: 'runtime.info',
  kind: 'query',
  input: Schema.Struct({}),
  output: Schema.Struct({ project: Schema.NullOr(Schema.String), trust: Schema.NullOr(Schema.Struct({ status: Schema.String })) }),
})
const projectsList = defineOperation({
  id: 'projects.list',
  kind: 'query',
  input: Schema.Struct({ images: Schema.optionalKey(Schema.Boolean), includeArchived: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ projects: Schema.Array(Schema.Struct({ path: Schema.String })) }),
})
const trustStatus = defineOperation({
  id: 'trust.status',
  kind: 'query',
  input: Schema.Struct({ project: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ project: Schema.String, status: Schema.String }),
})

/** What the fixture supervisor answers: a running process in the folder it was given. */
const started = (input: { readonly name: string; readonly command: string; readonly cwd?: string | undefined }): Process => ({
  name: input.name,
  command: input.command,
  cwd: input.cwd ?? '',
  thread: null,
  env: {},
  ports: {},
  restart: { policy: 'never', maxRestarts: 0 },
  status: 'running',
  pid: 1,
  exitCode: null,
  restarts: 0,
  startedAt: 0,
  updatedAt: 0,
  log: '',
  note: null,
  terminal: false,
})

/** The installation's project (trusted), the registered folders, the folders `trust.status` calls trusted, and the starts. */
const fixtures = (own: string, registered: ReadonlyArray<string>, trusted: ReadonlyArray<string>, starts: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'runtime-fixture',
    version: '0.0.0',
    operations: [runtimeInfo, projectsList, trustStatus, processesStart],
    setup: Effect.succeed([
      contribute(processesStart).impl({
        name: 'fixture',
        run: input =>
          Effect.as(
            Ref.update(starts, all => [...all, `${input.name} in ${input.cwd ?? '?'}`]),
            started(input),
          ),
      }),
      contribute(runtimeInfo).impl({ name: 'fixture', run: () => Effect.succeed({ project: own, trust: { status: 'trusted' } }) }),
      contribute(projectsList).impl({ name: 'fixture', run: () => Effect.succeed({ projects: registered.map(path => ({ path })) }) }),
      contribute(trustStatus).impl({
        name: 'fixture',
        run: input => Effect.succeed({ project: input.project ?? own, status: trusted.includes(input.project ?? own) ? 'trusted' : 'untrusted' }),
      }),
    ]),
  })

const setup = (trustOther: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const own = yield* fs.makeTempDirectoryScoped({ prefix: 'scripts-own-' })
    const other = yield* fs.makeTempDirectoryScoped({ prefix: 'scripts-other-' })
    const stranger = yield* fs.makeTempDirectoryScoped({ prefix: 'scripts-stranger-' })
    const t3 = (name: string) => JSON.stringify({ scripts: [{ name, command: `echo ${name}` }] })
    yield* fs.writeFileString(path.join(own, 't3.json'), t3('Own'))
    yield* fs.writeFileString(path.join(other, 't3.json'), t3('Other'))
    yield* fs.writeFileString(path.join(stranger, 't3.json'), t3('Stranger'))
    const starts = yield* Ref.make<ReadonlyArray<string>>([])
    const kernel = yield* makeKernel([
      makeProjectScriptsPlugin({ sources: ['notrecode', 't3json'], scripts: [{ id: 'setup', name: 'Setup', command: 'echo setup' }] }),
      fixtures(own, [other], trustOther ? [other] : [], starts),
    ]).pipe(Effect.provide(NodeServices.layer))

    return { own, other, stranger, kernel, starts }
  })

const ids = (listed: { readonly scripts: ReadonlyArray<{ readonly id: string }> }) => listed.scripts.map(script => script.id)

describe('projectScripts.list on a named project', () => {
  it.effect("reads a trusted registered project's t3.json, and the installation's by default", () =>
    Effect.gen(function* () {
      const { own, other, kernel } = yield* setup(true)
      assert.deepStrictEqual(ids(yield* kernel.invoke(projectScriptsList, { project: other })), ['setup', 'other'])
      assert.deepStrictEqual(ids(yield* kernel.invoke(projectScriptsList, { project: own })), ['setup', 'own'])
      assert.deepStrictEqual(ids(yield* kernel.invoke(projectScriptsList, {})), ['setup', 'own'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("keeps an untrusted registered project's t3.json unread", () =>
    Effect.gen(function* () {
      const { other, kernel } = yield* setup(false)
      assert.deepStrictEqual(ids(yield* kernel.invoke(projectScriptsList, { project: other })), ['setup'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a folder that is not a registered project', () =>
    Effect.gen(function* () {
      const { stranger, kernel } = yield* setup(true)
      const refused = yield* kernel.invoke(projectScriptsList, { project: stranger }).pipe(Effect.flip)
      assert.strictEqual(refused._tag, 'ThreadOrProjectInvalid')
      if (refused._tag === 'ThreadOrProjectInvalid') assert.strictEqual(refused.reason, 'unregistered')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("runs a script in a registered project's folder, its t3.json's too, and refuses a stranger or both targets", () =>
    Effect.gen(function* () {
      const { other, stranger, kernel, starts } = yield* setup(true)
      const ran = yield* kernel.invoke(projectScriptsRun, { id: 'other', project: other })
      assert.strictEqual(ran.process.cwd, other)
      yield* kernel.invoke(projectScriptsRun, { id: 'setup', project: other })
      assert.deepStrictEqual(yield* Ref.get(starts), [`script:other in ${other}`, `script:setup in ${other}`])
      const refused = yield* kernel.invoke(projectScriptsRun, { id: 'setup', project: stranger }).pipe(Effect.flip)
      assert.strictEqual(refused._tag, 'ThreadOrProjectInvalid')
      const both = yield* kernel.invoke(projectScriptsRun, { id: 'setup', project: other, thread: 't1' }).pipe(Effect.flip)
      assert.strictEqual(both._tag, 'ThreadOrProjectInvalid')
      if (both._tag === 'ThreadOrProjectInvalid') assert.strictEqual(both.reason, 'both')
      assert.lengthOf(yield* Ref.get(starts), 2, 'a refused run starts nothing')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
