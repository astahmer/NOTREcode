import { Host } from '@notrecode/host'
import { installationHomeOf, lastQueryRouteFile, type QueryRouteReason, readFileSettings } from '@notrecode/runtime-contracts/cli-settings'
import { cliErrors, type CliFailure } from '../errors.ts'
import { Config, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { projectPath } from '../project.ts'
import { reach } from '../reach.ts'
import { buildKey } from './build-id.ts'
import { envKey } from './environment.ts'
import { asksOtherBoot, sharedServerMode } from './setting.ts'
import { decodeServerFile, type ServerFile, slotPaths, writeAtomic } from './slot.ts'

/**
 * Where a one-shot query runs: the address and token of a running shared daemon (its URL already names this command's
 * project), or in-process with the reason, which `notre doctor` reports for the last query.
 */
export type QueryRoute =
  | { readonly _tag: 'Daemon'; readonly url: string; readonly token: string }
  | { readonly _tag: 'InProcess'; readonly reason: Exclude<QueryRouteReason, 'daemon' | 'fallback'> }

const inProcess = (reason: Exclude<QueryRouteReason, 'daemon' | 'fallback'>): QueryRoute => ({ _tag: 'InProcess', reason })

const readText = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.readFileString(file)
  }).pipe(Effect.option)

/** This command's installation home and the environment its slot is keyed by, as the daemon that serves it saw them. */
const installation = Effect.gen(function* () {
  const path = yield* Path.Path
  const host = yield* Host
  const env = { ...(yield* host.env) }
  const configuredHome = yield* Config.option(Config.String('NOTRECODE_HOME'))
  const configuredUserHome = yield* Config.option(Config.String('HOME'))

  if (Option.isSome(configuredHome)) env.NOTRECODE_HOME = configuredHome.value
  if (Option.isSome(configuredUserHome)) env.HOME = configuredUserHome.value
  return { home: installationHomeOf({ env, path }), env }
})

/** Ends once a busy daemon answers, stopped, or gave its address up. */
const freed = Effect.fn('query daemon freed')(function* (daemon: { readonly server: ServerFile; readonly token: string }): Effect.fn.Return<void> {
  const host = yield* Host
  yield* reach.answered(daemon.server.url)
  if (!(yield* host.isAlive(daemon.server.pid)) || (yield* reach.state(daemon.server.url, daemon.token)) !== 'busy') return
  yield* freed(daemon).pipe(Effect.delay('250 millis'))
})

/**
 * Where a one-shot query runs instead of booting a runtime: `cli.queriesViaDaemon` is on (the default since the owner
 * agreed, 2026-12-06: plans/03-harness.md keeps one-shot mutations in-process), the shared server is not `off`, the
 * invocation asks for the boot the daemon runs (no `--safe`, profile or LKG rollback), and a daemon of this exact build,
 * home and secret set runs and proved that it holds its slot's token. Nothing is started and nothing is written: no key,
 * no slot, no daemon. A busy daemon is waited for and fails with code `timeout` when it stays silent; one that runs and
 * does not prove itself fails with `server_unproven`.
 */
export const queryRoute: Effect.Effect<QueryRoute, CliFailure, FileSystem.FileSystem | Path.Path> = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { home, env } = yield* installation
  if (home === undefined) return inProcess('no-daemon')
  const settings = yield* readFileSettings({ home }).pipe(
    Effect.map(read => read.settings.cli),
    Effect.orElseSucceed(() => undefined),
  )
  if (settings?.queriesViaDaemon === false) return inProcess('setting-off')
  if (yield* asksOtherBoot) return inProcess('other-boot')
  const mode = sharedServerMode({
    env: Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_SHARED_SERVER'))),
    file: settings?.sharedServer,
  })
  if (mode === 'off') return inProcess('shared-server-off')
  // The slot name derives from the home's key; a home with no key has never run a daemon, and a read never creates one.
  const key = yield* fs.readFile(path.join(home, 'servers', 'key')).pipe(Effect.option)
  if (Option.isNone(key) || key.value.length !== 32) return inProcess('no-daemon')
  const paths = yield* slotPaths({ home, build: yield* buildKey, envKey: yield* envKey({ key: key.value, env }) })
  const server = Option.flatMap(yield* readText(paths.serverFile), text =>
    Option.flatMap(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(text), decodeServerFile),
  )
  const token = Option.filter(
    Option.map(yield* readText(paths.token), text => text.trim()),
    text => text.length > 0,
  )
  const project = yield* Effect.flatMap(projectPath, cwd => fs.realPath(cwd)).pipe(Effect.option)

  if (Option.isNone(server) || Option.isNone(token) || Option.isNone(project)) return inProcess('no-daemon')
  const host = yield* Host
  // A dead daemon's port may belong to another program by now.
  if (!(yield* host.isAlive(server.value.pid))) return inProcess('no-daemon')
  const { url } = server.value
  const daemon = { server: `the shared server (pid ${String(server.value.pid)})`, url, restart: 'notre server restart' }
  const state = yield* reach.state(url, token.value)
  if (state === 'gone') return inProcess('no-daemon')
  if (state === 'unproven') return yield* Effect.fail(reach.unproven(daemon))
  if (state === 'busy') {
    yield* reach.waited({ ...daemon, until: freed({ server: server.value, token: token.value }) })
    // Read again rather than trusted: a restart rewrites the slot.
    return yield* queryRoute
  }

  return { _tag: 'Daemon', url: `${url}?project=${encodeURIComponent(project.value)}`, token: token.value } satisfies QueryRoute
}).pipe(Effect.catch(error => (cliErrors.isCliFailure(error) ? Effect.fail(error) : Effect.succeed(inProcess('no-daemon')))))

/**
 * Writes where the last one-shot query ran (`<home>/servers/last-query.json`), for `notre doctor`. Best effort: a home that
 * will not take the file costs the doctor line, never the query.
 */
export const recordQueryRoute = Effect.fn('query route record')(
  function* (record: { readonly operation: string; readonly route: QueryRouteReason; readonly at: number }) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { home } = yield* installation
    if (home === undefined) return
    const file = path.join(home, ...lastQueryRouteFile)
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    yield* writeAtomic({ file, text: JSON.stringify({ operation: record.operation, route: record.route, at: record.at }) })
  },
  effect => Effect.ignore(effect),
)
