import { installationHomeOf } from '@notrecode/runtime-contracts/cli-settings'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { Host } from '@notrecode/host'
import { Clock, Config, Effect, FileSystem, Option, Path, Schedule, Schema } from 'effect'
import { confirm } from '../confirm.ts'
import { cliErrors, type CliFailure } from '../errors.ts'
import { Output, render } from '../output.ts'
import { projectPath } from '../project.ts'
import type { CliRequirements } from '../runtime.ts'
import { CliSettings } from '../settings.ts'
import { type DaemonTarget, type SharedServerAttached, sharedServer, sharedServerSlots } from './attach.ts'
import type { ServerInfo } from './server-plugin.ts'
import { envKey } from './environment.ts'
import { homeKey, type ServerFile, type SlotPaths } from './slot.ts'

/**
 * `notre server status|stop|restart|reload|unload`: the commands a person uses on the shared terminal server it never
 * started by hand (plans/03-harness.md "Shared kernel for terminal sessions", §2.9, §2.11). They read this home's slots,
 * ask a daemon at its own address (`/invoke/server.*` needs no project), and only a reload, an unload or a `stop --now`
 * changes a running daemon; everything else is a read.
 */

/** One slot of this home, with the token from its `token` file. */
interface SlotEntry {
  readonly paths: SlotPaths
  readonly server: ServerFile
  readonly token: string
}

/** A daemon that answered: what a command may act on. */
interface HostedDaemon {
  readonly target: DaemonTarget
  readonly info: ServerInfo
  readonly log: string
  readonly pid: number
}

const installation = Effect.gen(function* () {
  const host = yield* Host
  const path = yield* Path.Path
  const env = yield* host.env
  // The home a command acts on is this invocation's (`NOTRECODE_HOME` from the environment or a config file). The daemon a
  // `restart` starts receives it explicitly: a starter's environment is not the authority on which home it serves.
  const fromEnvironment = yield* Config.option(Config.String('NOTRECODE_HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>()))

  const home = installationHomeOf({ env, path, home: Option.getOrUndefined(fromEnvironment) })
  return { host, path, env, home }
})

const tokenOf = Effect.fn('token of')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readFileString(file).pipe(
    Effect.map(text => text.trim()),
    Effect.option,
    Effect.map(Option.filter(token => token.length > 0)),
  )
})

/** The slots of a home whose daemon may be acted on: a slot whose token file is gone is reported by `status`, never used. */
const targetsOf = Effect.fn('targets of')(function* (home: string) {
  const slots = yield* sharedServerSlots.allSlots(home)
  const entries = yield* Effect.forEach(
    slots,
    slot =>
      Effect.gen(function* () {
        const token = yield* tokenOf(slot.paths.token)

        return Option.isNone(token) ? undefined : ({ ...slot, token: token.value } satisfies SlotEntry)
      }),
    { concurrency: 8 },
  )

  return entries.filter((entry): entry is SlotEntry => entry !== undefined)
})

/** The daemons of this home that answer: the only ones `reload` and `unload` may act on. */
const hostedDaemons = Effect.fn('hosted daemons')(function* (home: string) {
  const entries = yield* targetsOf(home)
  const daemons = yield* Effect.forEach(
    entries,
    entry =>
      Effect.gen(function* () {
        const target = { url: entry.server.url, token: entry.token }
        const info = yield* sharedServerSlots.daemonInfo(target)

        if (Option.isNone(info)) return undefined
        return { target, info: info.value, log: entry.paths.log, pid: entry.server.pid } satisfies HostedDaemon
      }),
    { concurrency: 8 },
  )

  return daemons.filter((daemon): daemon is HostedDaemon => daemon !== undefined)
})

/** The clock a person reads on a project's load line (`14:32`). */
const clockOf = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })

const uptime = (millis: number) => {
  const seconds = Math.round(millis / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/** What `notre server status` reports, in a shape `--json` can print. */
export interface ServerStatusReport {
  readonly home: string
  readonly servers: ReadonlyArray<{
    readonly pid: number
    readonly build: string
    readonly url: string
    readonly startedAt: number
    readonly uptimeMs: number
    readonly draining: boolean
    readonly reachable: boolean
    readonly log: string
    readonly projects: ServerInfo['projects']
  }>
}

/** The terminal's columns, or the 80 these screens are drawn at when nothing reported a width. */
const widthOf = (settings: { readonly width?: number | undefined }) => (settings.width === undefined || settings.width <= 0 ? 80 : settings.width)

/** One daemon as a person reads it: the state as a word first, then the facts in one column, home included. */
const daemonLines = (server: ServerStatusReport['servers'][number], home: string, width: number): ReadonlyArray<string> => {
  const state = server.reachable
    ? presentation.statusLabel(server.draining ? 'warning' : 'ok', { word: server.draining ? 'draining' : 'running' })
    : presentation.statusLabel('warning', { word: 'not answering' })
  return [
    `${state} · pid ${server.pid}`,
    ...presentation.keyValues(
      [
        { key: 'build', value: server.build },
        { key: 'url', value: server.url },
        { key: 'up', value: uptime(server.uptimeMs) },
        { key: 'home', value: home },
      ],
      { width, indent: '  ' },
    ),
  ]
}

/** What one hosted project occupies, one row per count, so a long project path never crowds the numbers off the line. */
const projectLines = (project: ServerStatusReport['servers'][number]['projects'][number], width: number): ReadonlyArray<string> => [
  `  ${project.project}`,
  ...presentation.keyValues(
    [
      { key: 'sessions', value: String(project.sessions) },
      { key: 'connections', value: String(project.connections) },
      { key: 'driving', value: String(project.driving.length) },
      { key: 'generation', value: String(project.generation) },
      { key: 'loaded', value: clockOf(project.loadedAt) },
      { key: 'restarting', value: project.pendingRestart.length === 0 ? undefined : project.pendingRestart.join(', ') },
    ],
    { width, indent: '    ' },
  ),
]

const status = Effect.fn('cli status')(function* (): Effect.fn.Return<void, never, CliRequirements> {
  const out = yield* Output
  const { home } = yield* installation
  const width = widthOf(yield* CliSettings)
  const lines = (lines: ReadonlyArray<string>) => Effect.forEach(lines, line => out.line(line), { discard: true })
  if (home === undefined)
    return yield* lines(
      presentation.emptyState({
        subject: presentation.statusLabel('idle', { word: 'no shared server' }),
        scope: 'in this shell',
        next: { command: 'set NOTRECODE_HOME', why: 'neither NOTRECODE_HOME nor HOME is set, so there is no installation home to look in' },
      }),
    )
  const slots = yield* sharedServerSlots.allSlots(home)
  const now = yield* Clock.currentTimeMillis
  const servers = yield* Effect.forEach(
    slots,
    slot =>
      Effect.gen(function* () {
        const token = yield* tokenOf(slot.paths.token)
        const info = Option.isNone(token) ? Option.none<ServerInfo>() : yield* sharedServerSlots.daemonInfo({ url: slot.server.url, token: token.value })

        return {
          pid: slot.server.pid,
          build: slot.server.build,
          url: slot.server.url,
          startedAt: slot.server.startedAt,
          uptimeMs: Math.max(0, now - slot.server.startedAt),
          draining: Option.match(info, { onNone: () => false, onSome: found => found.draining }),
          reachable: Option.isSome(info),
          log: slot.paths.log,
          projects: Option.match(info, { onNone: () => [], onSome: found => found.projects }),
        } satisfies ServerStatusReport['servers'][number]
      }),
    { concurrency: 8 },
  )
  const report: ServerStatusReport = { home, servers }
  yield* render(
    report,
    Effect.gen(function* () {
      if (servers.length === 0) {
        yield* lines(
          presentation.emptyState({
            subject: presentation.statusLabel('idle', { word: 'no shared server' }),
            scope: `for ${home}`,
            next: { command: '`notre server restart`', why: 'starts one now (or run `notre` in a project)' },
          }),
        )
        return
      }
      for (const server of servers) {
        yield* lines(daemonLines(server, home, width))
        if (!server.reachable) {
          yield* out.line(`  its slot is stale: read ${server.log}`)
          yield* out.line('  next: `notre server stop --now --yes` signals only that pid')
          continue
        }
        for (const project of server.projects) {
          yield* lines(projectLines(project, width))
          // A project keeps the config and scripted-model files it read at boot: name the command that applies an edit.
          if (project.changedConfig.length > 0)
            yield* out.line(`    config changed since it loaded (${project.changedConfig.join(', ')}): \`notre server reload ${project.project}\``)
        }
        if (server.projects.length === 0) yield* out.line('  no project is loaded; the next attach boots one')
      }
    }),
  )
})

/** Waits for a pid to go away, answering whether it did. */
const waitGone = Effect.fn('gone wait')(function* (pid: number, timeoutMs: number) {
  const host = yield* Host
  const deadline = (yield* Clock.currentTimeMillis) + timeoutMs
  while (true) {
    if (!(yield* host.isAlive(pid))) return true
    if ((yield* Clock.currentTimeMillis) >= deadline) return false
    yield* Effect.sleep('100 millis')
  }
})

const LockFile = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int }))

/**
 * Removes the slot files of a daemon that is gone, only while they still name that pid: a newer daemon may already own
 * the slot, and its files are its own (opencode `service.ts:184-196`).
 */
const removeOwnSlot = (entry: SlotEntry, pid: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const named = yield* fs.readFileString(entry.paths.serverLock).pipe(Effect.option)
    if (Option.isSome(named) && Option.match(Schema.decodeUnknownOption(LockFile)(named.value), { onNone: () => false, onSome: lock => lock.pid === pid })) {
      yield* fs.remove(entry.paths.directory, { recursive: true, force: true })
      return
    }
    // A killed daemon keeps both files; the `server.json` pid is the same evidence, and the slot is ours while it matches.
    const written = yield* fs.readFileString(entry.paths.serverFile).pipe(Effect.option)
    const ServerPid = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int }))
    if (Option.isSome(written) && Option.match(Schema.decodeUnknownOption(ServerPid)(written.value), { onNone: () => false, onSome: file => file.pid === pid }))
      yield* fs.remove(entry.paths.directory, { recursive: true, force: true })
  }).pipe(Effect.ignore)

interface StopOptions {
  /** Interrupt the turns it runs: SIGTERM, then SIGKILL after ten seconds. Asks unless `yes`. */
  readonly now: boolean
  /** The person already agreed on the command line. */
  readonly yes: boolean
}

const stop = Effect.fn('cli stop')(function* (options: StopOptions): Effect.fn.Return<void, CliFailure, CliRequirements> {
  const out = yield* Output
  const host = yield* Host
  const { home } = yield* installation
  if (home === undefined) return yield* out.line('no shared server: neither NOTRECODE_HOME nor HOME is set.')
  const entries = yield* targetsOf(home)
  if (entries.length === 0) return yield* out.line(`no shared server runs for ${home}`)
  if (options.now) {
    const proceed = yield* confirm({
      yes: options.yes,
      question: `Stop the shared server now? It interrupts the turns ${entries.length === 1 ? 'it runs' : 'they run'}.`,
      unattended: {
        message: 'stopping the shared server now interrupts the turns it runs',
        hint: 'Pass `--yes` to agree, or omit `--now` to let it drain and exit once idle.',
      },
    })
    if (!proceed) return yield* out.line('left it running')
  }
  yield* Effect.forEach(
    entries,
    entry => {
      const pid = entry.server.pid
      return Effect.gen(function* () {
        const drained = yield* sharedServerSlots.drain({ url: entry.server.url, token: entry.token })
        if (!options.now) {
          yield* out.line(
            drained
              ? `draining pid ${pid} (${entry.server.build}): it takes no new session and exits once idle`
              : `pid ${pid} did not answer; it exits on its own once its home or slot is gone`,
          )
          return
        }
        if (!(yield* host.isAlive(pid))) {
          yield* removeOwnSlot(entry, pid)
          return yield* out.line(`pid ${pid} was already gone; its stale slot files were removed`)
        }
        yield* host.signalGroup({ pid, signal: 'SIGTERM' }).pipe(Effect.ignore)
        const exited = yield* waitGone(pid, 10_000)
        if (!exited) {
          yield* host.signalGroup({ pid, signal: 'SIGKILL' }).pipe(Effect.ignore)
          yield* waitGone(pid, 5_000)
        }
        yield* removeOwnSlot(entry, pid)
        yield* out.line(`stopped pid ${pid} (${entry.server.build})${exited ? '' : ' with SIGKILL'}`)
      })
    },
    { concurrency: 1, discard: true },
  )
})

const noStart = () =>
  cliErrors.failure(
    'the shared server did not start',
    'Run `notre server status` for what this home holds, read the slot log, or set cli.sharedServer off to always run in-process.',
    'server_unreachable',
  )

const started = Effect.fn('cli started')(function* (options: { readonly pid: number; readonly build: string; readonly url: string }) {
  const out = yield* Output
  yield* out.line(`started pid ${options.pid} (${options.build}) at ${options.url}`)
  yield* out.line('`notre server stop` drains it; `notre server status` lists the projects it hosts.')
})

/**
 * Stops every daemon of this shell's slot, by the pid its `server.json` names. A graceful drain first (it removes its own
 * slot files); a daemon that is busy with a loaded project does not exit on drain, so restart replaces it: SIGTERM, then
 * SIGKILL after the grace. Only this slot's pids are signalled, never another secret set's daemon or another process.
 */
const stopSlot = Effect.fn('slot stop')(function* (options: { readonly home: string; readonly environmentKey: string }) {
  const host = yield* Host
  const slots = yield* sharedServerSlots.allSlots(options.home)
  const mine = slots.filter(slot => slot.server.envKey === options.environmentKey)
  yield* Effect.forEach(
    mine,
    slot =>
      Effect.gen(function* () {
        const pid = slot.server.pid
        const token = yield* tokenOf(slot.paths.token)
        if (Option.isSome(token)) yield* sharedServerSlots.drain({ url: slot.server.url, token: token.value })
        if (yield* waitGone(pid, 5_000)) return yield* removeOwnSlot({ ...slot, token: '' }, pid)
        yield* host.signalGroup({ pid, signal: 'SIGTERM' }).pipe(Effect.ignore)
        if (yield* waitGone(pid, 5_000)) return yield* removeOwnSlot({ ...slot, token: '' }, pid)
        yield* host.signalGroup({ pid, signal: 'SIGKILL' }).pipe(Effect.ignore)
        yield* waitGone(pid, 2_000)
        yield* removeOwnSlot({ ...slot, token: '' }, pid)
      }),
    { concurrency: 1, discard: true },
  )
})

/** After a restart: the new daemon answers `server.info`, so the printed pid is the one that serves, not the one that died. */
const answerInfo = Effect.fn('answer info')(function* (attached: SharedServerAttached) {
  const found = yield* sharedServerSlots
    .daemonInfo({ url: attached.server.url, token: attached.token })
    .pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: Option.isSome }), Effect.timeoutOption('15 seconds'))
  if (Option.isNone(found) || Option.isNone(found.value)) return yield* noStart()

  return found.value.value
})

const restart = Effect.fn('cli restart')(function* (): Effect.fn.Return<void, CliFailure, CliRequirements> {
  const { home, env } = yield* installation
  if (home === undefined) return yield* noStart()
  const withHome = { ...env, NOTRECODE_HOME: home }
  const environmentKey = yield* homeKey(home).pipe(
    Effect.flatMap(key => envKey({ key, env: withHome })),
    Effect.mapError(cliErrors.renderError),
  )
  yield* stopSlot({ home, environmentKey })
  const project = yield* projectPath.pipe(Effect.mapError(cliErrors.renderError))
  // The daemon must run in the home this command resolved, even when it came from a config file rather than the shell.
  const attached = yield* sharedServer({ project, mode: 'auto', env: withHome })
  if (Option.isNone(attached)) return yield* noStart()
  const info = yield* answerInfo(attached.value)
  yield* started({ pid: info.pid, build: info.build, url: attached.value.server.url })
})

/** The project a reload or unload names: the path the person gave, else the one this shell acts on. */
const namedProject = Effect.fn('named project')(function* (given: string | undefined) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const requested = given ?? (yield* projectPath.pipe(Effect.mapError(cliErrors.renderError)))
  const resolved = yield* fs.realPath(path.resolve(requested)).pipe(Effect.option)
  if (Option.isNone(resolved))
    return yield* cliErrors.failure(`${requested} does not exist`, 'Pass the directory of a project the shared server may host.', 'not_found')

  return resolved.value
})

const hasHint = Schema.is(Schema.Struct({ hint: Schema.String }))

const actOnProject = Effect.fn('act on project')(function* (options: {
  readonly operation: 'server.reload' | 'server.unload'
  readonly project: string
  readonly now: boolean
}) {
  const out = yield* Output
  const { home } = yield* installation
  if (home === undefined) return yield* cliErrors.failure('no installation home', 'Set NOTRECODE_HOME to the installation directory.', 'not_found')
  const daemons = yield* hostedDaemons(home)
  const hosting = daemons.filter(daemon => daemon.info.projects.some(project => project.project === options.project))
  if (hosting.length === 0)
    return yield* cliErrors.failure(
      `no shared server hosts ${options.project}`,
      'Attach to that project first (run `notre` there), or run `notre server status` for the projects this home hosts.',
      'not_found',
    )
  const input = options.operation === 'server.reload' && options.now ? { project: options.project, now: true } : { project: options.project }
  yield* Effect.forEach(
    hosting,
    daemon =>
      Effect.gen(function* () {
        const answer = yield* sharedServerSlots.daemonCall({ target: daemon.target, operation: options.operation, input })
        if (answer.status === 200) return
        const hint =
          hasHint(answer.body) && typeof answer.body.hint === 'string' ? answer.body.hint : `Read ${daemon.log} for why, or run \`notre server status\`.`
        return yield* cliErrors.failure(
          `${options.operation === 'server.reload' ? 'reload' : 'unload'} of ${options.project} failed with HTTP ${answer.status}`,
          hint,
          'server_unreachable',
        )
      }),
    { concurrency: 1, discard: true },
  )
  const verb = options.operation === 'server.reload' ? 'reloaded' : 'unloaded'
  yield* out.line(`${verb} ${options.project} on pid ${hosting.map(daemon => daemon.pid).join(', ')}`)
})

interface ProjectOptions {
  /** The project path; omitted means this shell's project. */
  readonly path: string | undefined
  /** Reload a busy project now: it interrupts its runs. Asks unless `yes`. */
  readonly now: boolean
  readonly yes: boolean
}

const reload = Effect.fn('cli reload')(function* (options: ProjectOptions): Effect.fn.Return<void, CliFailure, CliRequirements> {
  const project = yield* namedProject(options.path)
  if (options.now) {
    const proceed = yield* confirm({
      yes: options.yes,
      question: `Reload ${project} now? It interrupts the runs of that project.`,
      unattended: {
        message: 'reloading a busy project now interrupts its runs',
        hint: 'Pass `--yes` to agree, or omit `--now` to wait until the project is idle.',
      },
    })
    if (!proceed) return
  }
  yield* actOnProject({ operation: 'server.reload', project, now: options.now })
})

const unload = Effect.fn('cli unload')(function* (options: { readonly path: string }): Effect.fn.Return<void, CliFailure, CliRequirements> {
  const project = yield* namedProject(options.path)
  yield* actOnProject({ operation: 'server.unload', project, now: false })
})

/** The five commands a person runs on the shared server, as one namespace: `notre server status|stop|restart|reload|unload`. */
export const serverCommands = { status, stop, restart, reload, unload }
