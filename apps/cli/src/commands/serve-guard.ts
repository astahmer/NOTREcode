import { Host } from '@notrecode/host'
import { Effect, FileSystem, Option, Path } from 'effect'
import { cliErrors } from '../errors.ts'
import { lastServe } from '../last-serve.ts'
import { Output } from '../output.ts'
import { serveGuard } from '../serve-guard.ts'
import { served } from '../served.ts'
import { type InstallOptions, runProcess, shellEnvironment, waitFor } from './serve-install.ts'

/**
 * `notre serve install` on a Mac: the small launchd job that runs the guard (`../serve-guard.ts`), and `--remove`, which
 * takes it away again. Neither touches a server that runs. Nothing else installs it, an update included.
 */

const failure = (message: string, hint: string, code: Parameters<typeof cliErrors.failure>[2] = 'not_applied') => cliErrors.failure(message, hint, code)

const string = (text: string) => `<string>${serveGuard.xmlEscape(text)}</string>`

/**
 * The job. `AbandonProcessGroup`: launchd otherwise ends what a job started when the job ends. `Interactive`: without it
 * launchd slows the job down, and the server it starts keeps that.
 */
const plist = (options: {
  readonly home: string
  readonly searchPath?: string | undefined
  readonly environment?: ReadonlyArray<readonly [name: string, value: string]>
}): string => {
  const variables = [
    ['NOTRECODE_HOME', options.home] as const,
    ...(options.searchPath === undefined ? [] : [['PATH', options.searchPath] as const]),
    ...(options.environment ?? []),
  ]
  const log = string(`${options.home}/logs/serve.log`)
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${serveGuard.label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    ${string(serveGuard.script)}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${variables.map(([name, value]) => `    <key>${name}</key>\n    ${string(value)}`).join('\n')}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>${String(serveGuard.interval)}</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>StandardOutPath</key>
  ${log}
  <key>StandardErrorPath</key>
  ${log}
</dict>
</plist>
`
}

const domain = Effect.gen(function* () {
  const answered = yield* runProcess(['id', '-u'])

  return `gui/${answered.output.trim()}`
})

/** Takes the job out of launchd, and waits until its name is free: `bootout` answers before that. */
const unload = Effect.fn('serve guard unload')(function* (input: { readonly launchctl: string; readonly label: string }) {
  const target = `${yield* domain}/${input.label}`
  const free = runProcess([input.launchctl, 'print', target]).pipe(Effect.map(result => result.code !== 0))
  if (yield* free) return
  yield* runProcess([input.launchctl, 'bootout', target])
  if (!(yield* waitFor(free, 60)))
    return yield* failure(`launchd still runs ${input.label}`, `Run \`launchctl bootout ${target}\` to see why, then run this command again.`)
})

/** Loads the job, also over one that is still loaded: launchd refuses a second load and keeps the old file's settings. */
const load = Effect.fn('serve guard load')(function* (input: { readonly launchctl: string; readonly label: string; readonly file: string }) {
  yield* unload(input)
  const loaded = yield* runProcess([input.launchctl, 'bootstrap', yield* domain, input.file])
  if (loaded.code !== 0)
    return yield* failure(
      `launchd did not take ${input.file} (exit ${String(loaded.code)}): ${loaded.output.trim()}`,
      'Run it from Terminal in a session on this Mac: over SSH with nobody logged in, launchd has no place for it.',
    )
})

type GuardInstallOptions = InstallOptions & { readonly launchctl?: string }

const linuxOnly = (options: GuardInstallOptions) =>
  [
    ['--drain', options.drain],
    ['--host', options.host !== undefined],
    ['--port', options.port !== undefined],
    ['--hot', options.hot !== undefined],
    ['--project', options.project !== undefined],
    ['--profile', options.profile !== undefined],
  ].flatMap(([flag, given]) => (given === true ? [String(flag)] : []))

const install = Effect.fn('serve guard install')(function* (options: GuardInstallOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const out = yield* Output
  const home = yield* served.home
  const launchctl = options.launchctl ?? 'launchctl'
  const refused = linuxOnly(options)
  if (refused.length > 0)
    return yield* failure(
      `${refused.join(', ')} ${refused.length === 1 ? 'sets' : 'set'} up the Linux service; on a Mac this command installs a guard, which starts a server the way the last one was started`,
      'Leave it out. To change how the server runs, start it that way once (`notre serve --restart`, or `notre serve --port <n>`).',
      'config_invalid',
    )
  const account = yield* serveGuard.jobFile
  const file = options.directory === undefined ? account : path.join(options.directory, serveGuard.plistName)
  if (file === undefined)
    return yield* failure('cannot find your LaunchAgents folder: HOME is not set', 'Set HOME to your account home, then run it again.', 'config_invalid')
  const present = yield* fs.readFileString(file).pipe(Effect.option)
  if (Option.isSome(present) && !serveGuard.guards(present.value, home))
    return yield* failure(
      `${file} guards another installation, not ${home}; nothing was changed`,
      'This account has one guard. Remove that one first, with `NOTRECODE_HOME=<its home> notre serve install --remove`.',
    )

  const writable = <A, R>(work: Effect.Effect<A, { readonly message: string }, R>) =>
    work.pipe(Effect.mapError(error => failure(`could not change the guard: ${error.message}`, `Check that you own ${file} and ${home}, then run it again.`)))
  if (options.remove) {
    if (options.directory === undefined) yield* unload({ launchctl, label: serveGuard.label })
    yield* writable(fs.remove(file, { force: true }))
    if (options.directory === undefined) yield* writable(serveGuard.forget(home))
    return yield* out.line(`guard: removed ${file}; a server that runs goes on, and nothing starts one after a crash`)
  }

  const environment = yield* (yield* Host).env
  const kept = yield* shellEnvironment({ environment, home })
  const folders = kept.searchPath?.split(':') ?? []
  // What starts the server once the build that ran last is cleaned away (`serveGuard.script`).
  const found = yield* Effect.filter(folders, folder => fs.exists(path.join(folder, 'notre')).pipe(Effect.orElseSucceed(() => false)))
  if (found.length === 0)
    return yield* failure(
      'the PATH the guard would keep has no `notre`, so it could start no server once an update removes the build that runs now; nothing was changed',
      'Run it from a login shell: `/bin/zsh -lic "notre serve install"`. If that finds no `notre`, add the folder that holds it to your PATH first.',
      'config_invalid',
    )
  yield* writable(
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true })
      yield* fs.makeDirectory(path.join(home, 'servers'), { recursive: true, mode: 0o700 })
      yield* fs.makeDirectory(path.join(home, 'logs'), { recursive: true, mode: 0o700 })
      yield* fs.writeFileString(file, plist({ home, ...kept }))
      if (options.directory === undefined) yield* serveGuard.forget(home)
    }),
  )
  yield* out.line(`guard: wrote ${file}`)
  if (options.directory !== undefined) return
  yield* load({ launchctl, label: serveGuard.label, file })
  yield* out.line(`guard: on. It looks every ${String(serveGuard.interval)} seconds and at login, and starts a server when none has run for a minute`)
  const last = Option.getOrUndefined(yield* lastServe.read(home))
  if (last === undefined) yield* out.status('It cannot start one yet: it learns how from the next server that starts. Run `notre serve --restart` once.')
  else if (last.stopped !== undefined) yield* out.status('The server was stopped on purpose, so it stays stopped until you start one with `notre serve`.')
  yield* out.status('`notre serve stop` still stops the server for good; `notre serve status` shows the guard; `notre serve install --remove` takes it away.')
})

/** `notre serve guard`, which only the job runs. */
const run = Effect.gen(function* () {
  yield* serveGuard
    .check({ home: yield* served.home, fallback: (yield* (yield* Host).env)[serveGuard.fallbackVariable] === '1' })
    .pipe(
      Effect.catchTag('PlatformError', error =>
        Effect.fail(failure(`the guard could not check the server: ${error.message}`, 'Check that the installation home can be written and has free space.')),
      ),
    )
})

export const serveGuardJob = { plist, load, unload, install, run } as const
