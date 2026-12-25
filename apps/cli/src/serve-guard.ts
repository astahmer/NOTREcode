import { Host, LockHolder } from '@notrecode/host'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { RestartFailures } from '@notrecode/runtime'
import { Clock, Config, Effect, FileSystem, Option, Path, Record, Schema } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { checkoutCommit } from './checkout-commit.ts'
import { lastServe } from './last-serve.ts'
import { Output } from './output.ts'
import { served } from './served.ts'
import { serveProgram, spawnServe } from './serve-successor.ts'
import { buildKey } from './shared-server/build-id.ts'

/**
 * The guard `notre serve install` puts on a Mac: launchd runs `script` at login and every 30 seconds, and only when no
 * server answers does that run `notre serve guard`, which decides here. It starts a server again after a crash or a
 * restart of the Mac, and does nothing else: a process that lives is never ended or replaced, and a server somebody
 * stopped stays stopped. The server itself is an ordinary one, not launchd's, so an update still hands over without
 * cutting a turn (orchestrator, 2026-12-25).
 */

/** launchd's name for the guard, and its file's. */
const label = 'com.notrecode.serve-guard'
const plistName = `${label}.plist`

/** When the guard acts. */
export interface GuardTiming {
  /** No server for this long, over this many checks, before one is started. */
  readonly silentFor: number
  readonly checks: number
  /** Starts without a server that stays, before it pauses. */
  readonly tries: number
  /** A server that still answered this long after a start stayed: the tries count from zero again. */
  readonly settledAfter: number
  /** How long a started server may boot before its silence counts. */
  readonly bootWithin: number
  /** How long `/health` may take. */
  readonly answerWithin: number
}
const timing: GuardTiming = { silentFor: 60_000, checks: 3, tries: 3, settledAfter: 600_000, bootWithin: 600_000, answerWithin: 5000 }
/** Set by `script` when it had to ask the installed `notre`. */
const fallbackVariable = 'NOTRECODE_SERVE_GUARD_FALLBACK'
/** How often launchd runs `script`, in seconds. */
const interval = 30

const Start = Schema.Struct({
  at: Schema.Number,
  /** Null when nothing could be started. */
  pid: Schema.NullOr(Schema.Int),
  why: Schema.String,
  /** Where the log ended before it, so its own output can be read alone. */
  logOffset: Schema.Int,
  error: Schema.optionalKey(Schema.String),
})
const Silent = Schema.Struct({ since: Schema.Number, checks: Schema.Int, pid: Schema.NullOr(Schema.Int), reported: Schema.Boolean })
const Paused = Schema.Struct({ at: Schema.Number, build: Schema.String, error: Schema.String, hint: Schema.String })

/** `<home>/servers/guard.json`: what one check leaves for the next. */
const GuardState = Schema.Struct({
  silent: Schema.optionalKey(Silent),
  /** The starts since a server last stayed. */
  starts: Schema.Array(Start),
  lastStart: Schema.optionalKey(Start),
  paused: Schema.optionalKey(Paused),
})
export type GuardState = typeof GuardState.Type
const stateDocument = Schema.fromJsonString(GuardState)
const empty: GuardState = { starts: [] }

export interface GuardInput {
  readonly now: number
  readonly state: GuardState
  /** When a check last found the server answering. */
  readonly answeredAt: number | undefined
  /** The server of this home that lives, whether it answers or not. */
  readonly living: number | undefined
  readonly answers: boolean
  /** Whether the server the guard started last still runs, also before it holds the home. */
  readonly startedLives: boolean
  readonly stopped: boolean
  /** The code a start would run: a new one is worth trying after a pause. */
  readonly build: string
  readonly timing: GuardTiming
}

type GuardDecision =
  | { readonly _tag: 'Answers' | 'Stopped' | 'Booting' | 'Wait' | 'Paused'; readonly state: GuardState }
  /** It lives and does not answer: said once, never touched. */
  | { readonly _tag: 'Living'; readonly pid: number; readonly report: boolean; readonly state: GuardState }
  | { readonly _tag: 'Start' | 'Pause'; readonly state: GuardState }

/** What an earlier check left that still holds: a server that stayed, or new code, ends the tries and the pause. */
const current = ({ state, answeredAt, build, living, timing: { settledAfter } }: GuardInput): GuardState => {
  const last = state.starts.at(-1)
  const stayed = answeredAt !== undefined && last !== undefined && answeredAt >= last.at + settledAfter
  const resumed = state.paused !== undefined && (state.paused.build !== build || (answeredAt !== undefined && answeredAt > state.paused.at))
  const { silent, paused, ...rest } = state
  const silence = silent !== undefined && silent.pid === (living ?? null) && (answeredAt === undefined || answeredAt < silent.since)

  return {
    ...rest,
    ...(stayed || resumed ? { starts: [] } : {}),
    ...(paused === undefined || resumed ? {} : { paused }),
    ...(silence ? { silent } : {}),
  }
}

const decide = (input: GuardInput): GuardDecision => {
  const { now, living } = input
  const state = current(input)
  const { silent: before, ...calm } = state
  if (input.answers) return { _tag: 'Answers', state: calm }
  const last = state.starts.at(-1)
  const booting = last !== undefined && now - last.at < input.timing.bootWithin
  if (booting && (living === undefined ? input.startedLives : living === last.pid)) return { _tag: 'Booting', state: calm }
  if (living === undefined && input.stopped) return { _tag: 'Stopped', state: calm }
  if (living === undefined && state.paused !== undefined) return { _tag: 'Paused', state: calm }

  const silent = { since: before?.since ?? now, checks: (before?.checks ?? 0) + 1, pid: living ?? null, reported: before?.reported ?? false }
  const long = now - silent.since >= input.timing.silentFor && silent.checks >= input.timing.checks
  if (living !== undefined)
    return { _tag: 'Living', pid: living, report: long && !silent.reported, state: { ...state, silent: { ...silent, reported: silent.reported || long } } }
  if (!long) return { _tag: 'Wait', state: { ...state, silent } }
  return { _tag: state.starts.length >= input.timing.tries ? 'Pause' : 'Start', state: calm }
}

const filesOf = Effect.fn('serve guard files')(function* (home: string) {
  const path = yield* Path.Path
  const file = (name: string) => path.join(home, 'servers', name)

  return {
    state: file('guard.json'),
    /** Touched by every check. */
    checked: file('guard-checked'),
    /** Touched by every check that found the server answering. */
    answered: file('guard-answered'),
    /** The pid (or nothing) `script` leaves alone for five minutes: there is nothing to do about it. */
    quiet: file('guard-quiet'),
    /** Left while `notre serve guard` itself does not run. */
    failed: file('guard-failed'),
    /** Left once a notification said that no server runs and the check cannot start one. */
    told: file('guard-told'),
  }
})

/**
 * What launchd runs. The common case, a server that answers, costs one request and starts no Node. Only named fields are
 * read: the address record holds a password. Everything that needs a decision goes to the program that served last, or to
 * the installed `notre` once that program's files were cleaned away.
 */
const script = `cd "$NOTRECODE_HOME/servers" || exit 0
touch guard-checked
field() { /usr/bin/plutil -extract "$1" raw -o - "$2" 2>/dev/null; }
pid=$(field pid serve.lock)
alive=
[ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && alive=1
if [ -n "$alive" ]; then
  url=$(field url served.json)
  if [ -n "$url" ] && /usr/bin/curl -fs -m 5 --noproxy '*' -o /dev/null "$url/health"; then
    touch guard-answered
    exit 0
  fi
elif [ -n "$(field stopped.at last-serve.json)" ]; then
  exit 0
fi
if [ guard-quiet -nt guard-answered ] && [ "$(cat guard-quiet)" = "$pid" ] && [ -n "$(find guard-quiet -mmin -5)" ]; then
  exit 0
fi
program=$(field program last-serve.json)
[ -n "$program" ] || exit 0
there() {
  eval "set -- $1"
  for word; do
    case $word in /*) [ -e "$word" ] || return 1 ;; esac
  done
}
if there "$program"; then
  eval "$program serve guard"
elif command -v notre >/dev/null; then
  NOTRECODE_SERVE_GUARD_FALLBACK=1 notre serve guard
else
  echo "guard: the program that served last is gone, and there is no notre in the PATH the guard was installed with: $program"
  false
fi
if [ $? -eq 0 ]; then
  rm -f guard-failed guard-told
  exit 0
fi
printf %s "$pid" > guard-quiet
touch guard-failed
if [ -z "$alive" ] && [ ! -e guard-told ]; then
  touch guard-told
  osascript -e 'display notification "No server runs, and the guard cannot start one. Run notre serve in Terminal, then notre serve install." with title "NOTREcode"'
fi
`

const readState = Effect.fn('serve guard state read')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString((yield* filesOf(home)).state).pipe(Effect.option)

  return Option.getOrElse(
    Option.flatMap(text, body => Schema.decodeUnknownOption(stateDocument)(body)),
    () => empty,
  )
})

const writeState = Effect.fn('serve guard state write')(function* (home: string, state: GuardState) {
  const fs = yield* FileSystem.FileSystem
  const file = (yield* filesOf(home)).state
  yield* fs.writeFileString(`${file}.tmp`, Schema.encodeSync(stateDocument)(state), { mode: 0o600 })
  yield* fs.rename(`${file}.tmp`, file)
})

/** When a file was last touched; `undefined` when it is not there. */
const touchedAt = Effect.fn('serve guard touched')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* fs.stat(file).pipe(Effect.option)

  return Option.getOrUndefined(Option.flatMap(info, each => each.mtime))?.getTime()
})

/** The server of this home that lives: the lock's, else the one the address record names (an old one that lost its lock). */
const livingServer = Effect.fn('serve guard living')(function* (home: string) {
  const path = yield* Path.Path
  if (yield* served.heldLive(home)) return Option.getOrUndefined(yield* served.holder(home))
  const record = Option.getOrUndefined(yield* served.recorded(home))

  if (record === undefined) return undefined
  return (yield* LockHolder.holds({ pid: record.pid, lock: path.join(home, 'servers', 'served.json') })) ? record.pid : undefined
})

const answers = (url: string, within: number) =>
  HttpClient.get(`${url}/health`).pipe(
    Effect.map(response => response.status === 200),
    Effect.timeoutOption(within),
    Effect.map(Option.getOrElse(() => false)),
    Effect.orElseSucceed(() => false),
    Effect.provide(FetchHttpClient.layer),
  )

/** The text is an argument of the script, never part of it. */
const notify = (command: string, message: string) =>
  captureProcess({
    command,
    args: ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "NOTREcode"', '-e', 'end run', message],
    timeout: '10 seconds',
    maxBytes: 4096,
  }).pipe(Effect.ignore)

/** The code a start would run. A checkout keeps one build id across commits. */
const codeNow = Effect.gen(function* () {
  const build = yield* buildKey

  return build.startsWith('source-') ? `${build} ${(yield* checkoutCommit) ?? ''}` : build
})

const when = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

/** One check, as `script` asks for it. What it does it says in one line, which launchd appends to `serve.log`. */
const check = Effect.fn('serve guard check')(function* (options: {
  readonly home: string
  /** The program that served last is gone, and this is the installed one. */
  readonly fallback?: boolean
  readonly timing?: GuardTiming
  readonly osascript?: string
}) {
  const { home } = options
  const waits = options.timing ?? timing
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const out = yield* Output
  const files = yield* filesOf(home)
  const last = Option.getOrUndefined(yield* lastServe.read(home))
  if (last === undefined) return 'Unknown' as const
  const now = yield* Clock.currentTimeMillis
  const say = (line: string) => out.line(`guard ${new Date(now).toISOString()}: ${line}`)
  const before = yield* readState(home)
  const holder = Option.getOrUndefined(yield* served.holder(home))
  const living = yield* livingServer(home)
  const record = Option.getOrUndefined(yield* served.recorded(home))
  const lastPid = before.starts.at(-1)?.pid ?? undefined
  const build = yield* codeNow
  const decision = decide({
    now,
    state: before,
    answeredAt: yield* touchedAt(files.answered),
    living,
    answers: living !== undefined && record !== undefined && (yield* answers(record.url, waits.answerWithin)),
    startedLives: lastPid !== undefined && (yield* host.isAlive(lastPid)),
    stopped: last.stopped !== undefined,
    build,
    timing: waits,
  })
  const quiet = fs.writeFileString(files.quiet, holder === undefined ? '' : String(holder))
  const log = path.join(home, 'logs', 'serve.log')

  if (decision._tag === 'Answers') yield* fs.writeFileString(files.answered, '')
  if (decision._tag === 'Living' && decision.report)
    yield* say(`the server (pid ${String(decision.pid)}) lives but does not answer. It is left alone; \`notre serve --restart\` replaces it.`)
  if (decision._tag === 'Living' && decision.state.silent?.reported === true) yield* quiet
  if (decision._tag === 'Paused') yield* quiet
  if (decision._tag === 'Pause') {
    const failed = decision.state.starts.at(-1)
    const said =
      failed?.error === undefined
        ? RestartFailures.describe({
            output: yield* RestartFailures.outputSince(log, failed?.logOffset ?? 0),
            log,
            retry: 'run `notre serve` in Terminal',
          })
        : { error: failed.error, hint: 'Fix what it reports, then run `notre serve` in Terminal.' }
    const tries = String(decision.state.starts.length)
    yield* writeState(home, { ...decision.state, paused: { at: now, build, ...said } })
    yield* quiet
    yield* say(
      `started a server ${tries} times and none stayed: ${said.error}. It tries again on a new build, after \`notre serve install\` or once a server runs. ${said.hint}`,
    )
    yield* notify(options.osascript ?? 'osascript', `The server does not start (${tries} tries): ${said.error}. Run "notre serve" in Terminal.`)
    return decision._tag
  }
  if (decision._tag === 'Start') {
    const why = holder === undefined ? 'no server ran, and nobody had stopped it' : `the server (pid ${String(holder)}) ended without being stopped`
    const logOffset = yield* RestartFailures.logSize(log)
    const env = Record.filter(yield* host.env, (value): value is string => value !== undefined)
    delete env[fallbackVariable]
    const started = yield* spawnServe({
      home,
      // This check then runs on the installed build (`script`), which is the one to start.
      program: options.fallback === true ? yield* serveProgram(home) : last.program,
      args: ['serve', '--port', String(last.port), ...(last.host === undefined ? [] : ['--host', last.host]), '--no-hot', ...(last.pinned ? ['--pinned'] : [])],
      cwd: last.project,
      env: {
        ...env,
        NOTRECODE_HOME: home,
        NOTRECODE_PROJECT: last.project,
        ...(last.profile === undefined ? {} : { NOTRECODE_PROFILE: last.profile }),
        ...(last.safe ? { NOTRECODE_SAFE: '1' } : {}),
      },
      startedBy: 'guard',
    }).pipe(
      Effect.map(child => ({ pid: child.pid })),
      Effect.catch(error => Effect.succeed({ pid: null, error: error.message })),
    )
    const start = { at: now, why, logOffset, ...started }
    yield* writeState(home, { ...decision.state, starts: [...decision.state.starts, start], lastStart: start })
    if (options.fallback === true) yield* say('the program that served last is gone, so the build installed now is started')
    yield* say('error' in started ? `${why}; a new one could not be started: ${started.error}` : `${why}; started a new one (pid ${String(started.pid)})`)
    return decision._tag
  }
  yield* writeState(home, decision.state)

  return decision._tag
})

/** `~/Library/LaunchAgents` of the account, or `undefined` with no HOME. */
const jobFile = Effect.gen(function* () {
  const path = yield* Path.Path
  const userHome = yield* Config.option(Config.String('HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>()))

  return Option.getOrUndefined(
    Option.map(
      Option.filter(userHome, each => each !== ''),
      each => path.join(each, 'Library', 'LaunchAgents', plistName),
    ),
  )
})

const xmlEscape = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;')

/** Whether a guard's file watches over `home`: the account has one guard, and another installation's is not this one's to change. */
const guards = (plist: string, home: string) => plist.includes(`<key>NOTRECODE_HOME</key>\n    <string>${xmlEscape(home)}</string>`)

interface GuardStatus {
  readonly installed: boolean
  readonly lastCheckAt: number | null
  /** The check itself does not run: the program that served last is gone or broken. */
  readonly broken: boolean
  readonly lastStart: { readonly at: number; readonly pid: number | null; readonly why: string } | null
  readonly unanswered: { readonly since: number; readonly pid: number } | null
  readonly paused: { readonly at: number; readonly error: string; readonly hint: string } | null
  /** It cannot start a server yet: none has recorded how it was started. */
  readonly unknown: boolean
}

/** What `notre serve status` says of the guard; `undefined` where there is none to install. */
const inspect = Effect.fn('serve guard inspect')(function* (home: string) {
  const host = yield* Host
  if (host.platform !== 'darwin') return undefined
  const fs = yield* FileSystem.FileSystem
  const files = yield* filesOf(home)
  const file = yield* jobFile
  const plist = file === undefined ? Option.none<string>() : yield* fs.readFileString(file).pipe(Effect.option)
  const state = yield* readState(home)
  const { silent, lastStart, paused } = state
  const answeredAt = yield* touchedAt(files.answered)
  const status: GuardStatus = {
    installed: Option.isSome(plist) && guards(plist.value, home),
    lastCheckAt: (yield* touchedAt(files.checked)) ?? null,
    broken: (yield* touchedAt(files.failed)) !== undefined,
    lastStart: lastStart === undefined ? null : { at: lastStart.at, pid: lastStart.pid, why: lastStart.why },
    unanswered:
      silent === undefined || silent.pid === null || !silent.reported || (answeredAt !== undefined && answeredAt >= silent.since)
        ? null
        : { since: silent.since, pid: silent.pid },
    paused: paused === undefined || (answeredAt !== undefined && answeredAt > paused.at) ? null : { at: paused.at, error: paused.error, hint: paused.hint },
    unknown: Option.isNone(yield* lastServe.read(home)),
  }

  return { ...status, stale: status.installed && (yield* Clock.currentTimeMillis) - (status.lastCheckAt ?? 0) > 300_000 }
})

const lines = (guard: GuardStatus & { readonly stale: boolean }): ReadonlyArray<string> => {
  if (!guard.installed) return ['guard: not installed; `notre serve install` starts the server again after a crash or a restart of this Mac']
  const checked = guard.lastCheckAt === null ? 'has not checked yet' : `last check ${when(guard.lastCheckAt)}`
  return [
    `guard: installed, ${checked}${guard.stale ? '. It should check every 30 seconds: run `notre serve install` again' : ''}`,
    ...(guard.lastStart === null ? [] : [`guard: last start ${when(guard.lastStart.at)}, because ${guard.lastStart.why}`]),
    ...(guard.unknown ? ['guard: cannot start a server yet; it learns how from the next one that starts (`notre serve --restart`)'] : []),
    ...(guard.broken
      ? ['guard: its own check fails, so it starts nothing; read why in logs/serve.log, then run `notre serve --restart` and `notre serve install`']
      : []),
    ...(guard.unanswered === null
      ? []
      : [
          `guard: the server (pid ${String(guard.unanswered.pid)}) has not answered since ${when(guard.unanswered.since)}; \`notre serve --restart\` replaces it`,
        ]),
    ...(guard.paused === null
      ? []
      : [`guard: paused since ${when(guard.paused.at)}, no server it started stayed: ${guard.paused.error}. ${guard.paused.hint}`]),
  ]
}

/** Forgets what earlier checks left, the pause included. */
const forget = Effect.fn('serve guard forget')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  yield* Effect.forEach(Object.values(yield* filesOf(home)), file => fs.remove(file, { force: true }), { discard: true })
})

export const serveGuard = {
  label,
  fallbackVariable,
  plistName,
  interval,
  timing,
  script,
  decide,
  check,
  inspect,
  lines,
  when,
  forget,
  jobFile,
  guards,
  xmlEscape,
} as const
