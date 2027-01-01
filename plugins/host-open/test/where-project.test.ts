import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { ConfigProvider, Effect, Exit, FileSystem, Layer, Path, Schema } from 'effect'
import { makeHostOpenPlugin } from '@notrecode/host-open'
import { hostOpen, hostWhere } from '../src/contracts.ts'

/**
 * `machine.where` and `machine.open` on a project instead of a thread: the New page's details card, before any thread
 * exists. Only a registered project is accepted (the installation's own, or one `projects.list` names), resolved on the
 * server; a path stays inside its folder.
 */

/** The projects list as a fixture: what the resolver reads of it, naming the given folders. */
const projectsList = defineOperation({
  id: 'projects.list',
  kind: 'query',
  description: 'The folders threads run in.',
  input: Schema.Struct({ images: Schema.optionalKey(Schema.Boolean), includeArchived: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ projects: Schema.Array(Schema.Struct({ path: Schema.String })) }),
})
const listing = (paths: ReadonlyArray<string>) =>
  definePlugin({
    id: 'projects-fixture',
    version: '0.0.0',
    operations: [projectsList],
    setup: Effect.succeed([contribute(projectsList).impl({ name: 'fixture', run: () => Effect.succeed({ projects: paths.map(path => ({ path })) }) })]),
  })

const asOwner = withInvocation({ participant: { id: 'local', kind: 'human' }, scope: {}, correlationId: 'test' })

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const project = yield* fs.makeTempDirectoryScoped({ prefix: 'host-where-project-' })
  const stranger = yield* fs.makeTempDirectoryScoped({ prefix: 'host-where-stranger-' })
  const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'host-where-bin-' })
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'host-where-home-' })
  const argv = path.join(home, 'argv.txt')
  yield* fs.writeFileString(path.join(bin, 'zed'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${argv}"\nexit 0\n`)
  yield* fs.chmod(path.join(bin, 'zed'), 0o755)
  yield* fs.writeFileString(path.join(project, 'README.md'), '# p\n')
  const kernel = yield* makeKernel(
    [makeHostOpenPlugin({ home, applicationsDirs: [], cacheMillis: 0, launchTimeoutMillis: 3_000 }), toolsCorePlugin(), listing([project])],
    {},
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Workspace.layer(null),
        ShellJobs.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { PATH: bin, HOME: home } })),
      ),
    ),
  )

  return { fs, path, project, stranger, argv, kernel }
})

const failureTag = <A, E extends { readonly _tag: string }>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? exit.cause.reasons.map(reason => (reason._tag === 'Fail' ? reason.error._tag : reason._tag)) : []

describe('machine.where and machine.open on a project', () => {
  it.effect("names a registered project's folder, with no thread", () =>
    Effect.gen(function* () {
      const { path, project, kernel } = yield* setup
      const where = yield* kernel.invoke(hostWhere, { project }).pipe(asOwner)
      assert.strictEqual(where.folder, project)
      assert.strictEqual(where.name, path.basename(project))
      assert.strictEqual(where.editor, 'Zed')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a folder that is not a registered project, both a thread and a project, and neither', () =>
    Effect.gen(function* () {
      const { project, stranger, kernel } = yield* setup
      const unregistered = yield* kernel.invoke(hostWhere, { project: stranger }).pipe(asOwner, Effect.flip)
      assert.strictEqual(unregistered._tag, 'ThreadOrProjectInvalid')
      assert.strictEqual(unregistered._tag === 'ThreadOrProjectInvalid' ? unregistered.reason : null, 'unregistered')
      assert.include(unregistered._tag === 'ThreadOrProjectInvalid' ? unregistered.hint : '', 'notre projects add')
      const both = yield* kernel.invoke(hostWhere, { thread: 't1', project }).pipe(asOwner, Effect.flip)
      assert.strictEqual(both._tag === 'ThreadOrProjectInvalid' ? both.reason : null, 'both')
      const neither = yield* kernel.invoke(hostWhere, {}).pipe(asOwner, Effect.flip)
      assert.strictEqual(neither._tag === 'ThreadOrProjectInvalid' ? neither.reason : null, 'neither')
      // Open in editor takes the same check: no window opens on an unregistered folder.
      const opened = yield* kernel.invoke(hostOpen, { project: stranger }).pipe(asOwner, Effect.exit)
      assert.deepStrictEqual(failureTag(opened), ['ThreadOrProjectInvalid'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("opens a registered project's folder, and keeps a path inside it", () =>
    Effect.gen(function* () {
      const { fs, path, project, argv, kernel } = yield* setup
      const opened = yield* kernel.invoke(hostOpen, { project, editor: 'zed' }).pipe(asOwner)
      assert.strictEqual(opened.target, project)
      assert.deepStrictEqual((yield* fs.readFileString(argv)).trim().split('\n'), [project])
      const file = yield* kernel.invoke(hostOpen, { project, editor: 'zed', path: 'README.md', line: 1 }).pipe(asOwner)
      assert.strictEqual(file.target, path.join(project, 'README.md'))
      const escape = yield* kernel.invoke(hostOpen, { project, editor: 'zed', path: '../elsewhere' }).pipe(asOwner, Effect.exit)
      assert.deepStrictEqual(failureTag(escape), ['PathOutsideWorkspace'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a paired device, as for a thread', () =>
    Effect.gen(function* () {
      const { project, kernel } = yield* setup
      // A paired device: granted `machine.open`, but not the owner, and its screen is not this one.
      const phone = withInvocation({ participant: { id: 'phone', kind: 'human' }, scope: {}, correlationId: 'test' })
      const opened = yield* kernel
        .invoke(hostOpen, { project, editor: 'zed' })
        .pipe(phone, Effect.provideService(CallerGrant, new Set(['machine.open'])), Effect.exit)
      assert.deepStrictEqual(failureTag(opened), ['OpenRefused'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
