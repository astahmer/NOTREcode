import { type InstallationPlace, InstallationReadFailed, type InstallationReads, type ServeStatus } from '@notrecode/runtime-contracts/installation-reads'
import { Effect, FileSystem, Option } from 'effect'
import type { PlatformServices } from './profile.ts'

/**
 * The readers behind `serve.status` and `lkg.status`, over the same files `notre serve status` and `notre lkg status`
 * read. Every module is imported by the call: a boot that asks none pays nothing.
 */

const readable = (what: string, command: string) =>
  Effect.mapError(
    () =>
      new InstallationReadFailed({
        message: `${what} could not be read`,
        hint: `Run \`${command}\` in a terminal on this machine: it names the file and the reason.`,
      }),
  )

const serve = Effect.fn('serve status read')(function* ({ home }: InstallationPlace): Effect.fn.Return<ServeStatus, never, PlatformServices> {
  const { serveControl } = yield* Effect.promise(() => import('./commands/serve-control.ts'))
  const state = yield* serveControl.inspect(home)
  const nothing = { home, pid: null, url: null, answers: null, build: null, version: null, unit: null, startedBy: null, niceness: null }
  if (state._tag === 'Stopped') return { ...nothing, state: 'stopped' }
  if (state._tag === 'Unverified') return { ...nothing, state: 'unverified', pid: state.pid }

  return {
    home,
    state: 'serving',
    pid: state.pid,
    url: state.url,
    answers: state.answers,
    build: state.build ?? null,
    version: state.version ?? null,
    unit: state.unit ?? null,
    startedBy: state.startedBy ?? null,
    niceness: state.niceness ?? null,
  }
})

const lkg = Effect.fn('lkg status read')(function* (place: InstallationPlace) {
  const [{ LkgStore }, { LkgData }] = yield* Effect.promise(() => Promise.all([import('./lkg/store.ts'), import('./lkg/data.ts')]))
  const fs = yield* FileSystem.FileSystem
  const paths = yield* LkgStore.paths({ home: place.home })
  const settings = yield* LkgStore.readSettings(paths)
  const versions = yield* LkgStore.listVersions(paths)
  const id = yield* LkgStore.readCurrent(paths)
  const manifest = Option.isSome(id) ? Option.getOrUndefined(yield* LkgStore.readManifest({ paths, id: id.value })) : undefined
  const newer = manifest === undefined ? [] : LkgData.migrationsNewerThan({ data: yield* LkgData.readMigrations(place.sqlite), known: manifest.migrations })

  return {
    current:
      manifest === undefined
        ? null
        : {
            id: manifest.id,
            version: manifest.version,
            builtAt: manifest.builtAt,
            promotedAt: manifest.promotedAt,
            commitId: manifest.source?.commitId ?? null,
            checks: manifest.checks.map(({ name, runtime, ok }) => ({ name, runtime, ok })),
          },
    newerMigrations: newer.map(row => `${row.plugin}/${row.id}`),
    autoFallback: settings.autoFallback,
    launcherInstalled: yield* fs.exists(paths.shim),
    versions: versions.map(version => version.id),
  }
})

/** The readers bound to this process's platform services, for the runtime this CLI boots. */
export const installationReads = Effect.map(Effect.context<PlatformServices>(), (services): InstallationReads => ({
  serve: place => serve(place).pipe(Effect.provideContext(services)),
  lkg: place => lkg(place).pipe(Effect.provideContext(services), readable('the store of known good builds', 'notre lkg status')),
}))
