import { expect } from '@effect/vitest'
import { Config, Effect, FileSystem, Layer, Option } from 'effect'
import { SqlClient } from 'effect/sql'
import { freshDatabase, type FreshDatabaseRequest } from '../../packages/storage/src/fresh-database.ts'

/** A directory, not a URL: a DOM test environment (happy-dom) hands out a page URL, which named `/plugins`. */
const pluginsDirectory = `${import.meta.dirname}/../../plugins`
/** Tests about migrations, backups, setup and the first start: each of their homes migrates itself, as an installation does. */
const migratesItself = /\/(?:plugins\/backup|packages\/storage)\/|[/-](?:migrations?|backup|restore|onboarding|setup|upgrade|first-(?:run|start|boot))[-.]/u
/**
 * `NOTRECODE_TEST_DATABASE_COPY=0`: every home of the run migrates itself. main-check's run sets it (`shard-unit.ts --record`),
 * so a fault a copy would hide shows on main the same day.
 */
const copies = Effect.runSync(Config.String('NOTRECODE_TEST_DATABASE_COPY').pipe(Config.withDefault('1'))) !== '0'
let folders: Promise<ReadonlySet<string>> | undefined

/** The names of the `plugins/<id>` folders, read once per worker. */
const pluginFolders = () =>
  (folders ??= Effect.runPromise(
    Effect.flatMap(FileSystem.FileSystem, fs => fs.readDirectory(pluginsDirectory)).pipe(
      Effect.map(names => new Set(names)),
      Effect.provide(Layer.unwrap(Effect.promise(() => import('@effect/platform-node/NodeServices').then(services => services.layer)))),
    ),
  ))

/** The dev app's own plugin (`apps/web/src/server/demo-tool.ts`): ours, in no distribution and in no `plugins/` folder. */
const devPlugin = 'demo-tools'

/**
 * The plugins of a set a shared copy leaves out: those the test wrote. The repository's are the ones the runtime says its
 * distribution brought, those of a `plugins/<id>` folder (an app adds some itself: `config`, `plugin-manager`) and the dev
 * app's.
 */
export const testPlugins = Effect.fn('database test plugins')(function* (request: Pick<FreshDatabaseRequest, 'plugins' | 'distributed'>) {
  const ours = new Set([...request.distributed, devPlugin])
  const others = request.plugins.filter(id => !ours.has(id))
  if (others.length === 0) return others
  const folders = yield* Effect.promise(pluginFolders)

  return others.filter(id => !folders.has(id))
})

/** What makes this test's copies; none for a file `migratesItself` matches and for a database opened outside a test. */
const copying = Effect.gen(function* () {
  const file = expect.getState().testPath
  if (file === undefined || migratesItself.test(file)) return Option.none()
  const template = yield* Effect.promise(() => import('../../packages/storage/src/database-template.ts'))

  // After the import: main-check's record names this module for every file that boots, so a change to it runs them.
  return copies ? Option.some(template) : Option.none()
})

/**
 * Every runtime a test boots on a new home used to apply every plugin's migrations, most of the boot. This run's homes
 * start from a migrated copy instead (`packages/storage/src/database-template.ts`), loaded by the first test that boots.
 *
 * Every file shares the copies, which hold the migrations of the repository's plugins only (`testPlugins`). A plugin the
 * test wrote applies its own on top, in each home: two files may each call theirs `probe`, with different tables.
 */
freshDatabase.open = request =>
  Layer.unwrap(
    Effect.gen(function* () {
      const template = yield* copying
      if (Option.isNone(template)) return request.open(request.filename)
      const NodeServices = yield* Effect.promise(() => import('@effect/platform-node/NodeServices'))

      return template.value.openFromTemplate(request, yield* testPlugins(request)).pipe(Layer.provide(NodeServices.layer))
    }),
  )

/** The same for a test that builds its kernel itself (`makeKernelWithBus`) on a database file it opened. */
freshDatabase.boot = (plugins, boot) =>
  Effect.gen(function* () {
    const sql = yield* Effect.serviceOption(SqlClient.SqlClient)
    if (Option.isNone(sql)) return yield* boot
    const template = yield* copying
    if (Option.isNone(template)) return yield* boot

    return yield* template.value.bootFromTemplate({
      sql: sql.value,
      plugins,
      others: yield* testPlugins({ plugins, distributed: [] }),
      boot,
    })
  })
