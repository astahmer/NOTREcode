import { Effect, FileSystem, Path } from 'effect'
import { recordOutput as recordOutputIn, type RecordedOutput } from '@notrecode/cli-plugin/testing/recording'
import { scratch } from '@notrecode/cli-plugin/testing/scratch'
// This app's tests boot through the harness itself: importing the boot here registers it exactly as `runCliIn` always
// did. A plugin test reaches the same module by path, so either way one boot serves the run.
import './cli-boot.ts'

/**
 * The CLI test harness: `@notrecode/cli-plugin/testing` holds the contract and the shared helpers, the checkout's
 * `cli-boot.ts` holds the boot, and this module adds what only this app's own tests use (the fixture CLIs and the
 * recording directory under `apps/cli/artifacts`). Keep the surface here re-exported, not re-implemented.
 */
export { runCliIn, runMainIn, startCli } from '@notrecode/cli-plugin/testing'
export type { CliResult, CliRunOptions, CliStream } from '@notrecode/cli-plugin/testing'
export { scratch, withScript } from '@notrecode/cli-plugin/testing/scratch'
export type { Scratch } from '@notrecode/cli-plugin/testing/scratch'

/**
 * A scratch home that shares (`sharing: true`), as after the first Share: members, invitations, comments and drafts
 * load though one person uses it. A fresh home is solo and leaves them off (multiplayer M34).
 */
export const sharingScratch = Effect.gen(function* () {
  const path = yield* Path.Path
  const dirs = yield* scratch
  yield* dirs.writeFile(path.join(dirs.home, 'config.json'), `${JSON.stringify({ sharing: true })}\n`)

  return dirs
})

/** A fixture profile, keyed by its directory's basename (`claude`, `codex`, `opencode`): whether it is signed in. */
export interface FixtureProfiles {
  readonly [profile: string]: { readonly loggedIn: boolean }
}

/**
 * `opencode`, `claude` and `codex` as fixture CLIs on a PATH of their own. A command that probes a CLI by name (`notre
 * setup` asks `opencode auth list` whether a subscription is signed in) decides what it does from whatever the host
 * installed; these shims answer the drivers' own arguments from the same `fake-cli.mjs` the ai-accounts tests use.
 * An account on its CLI's default profile runs with no variable to move its home, so each shim names its own: the
 * fixture home's profile directory, never the machine's. `#!/bin/sh` with an absolute node keeps them runnable when
 * PATH holds nothing else. Returns the directory to put on PATH (`onlyOnPath`).
 */
export const fixtureClis = (options: { readonly root: string; readonly home: string; readonly profiles: FixtureProfiles }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const bin = path.join(options.root, 'bin')
    const fixture = path.join(import.meta.dirname, '..', '..', '..', 'plugins', 'ai-accounts', 'test', 'fixtures', 'fake-cli.mjs')
    const profiles = JSON.stringify(options.profiles)
    // The basename of each directory is the fixture profile's key; OpenCode's driver reads XDG_CONFIG_HOME, not the data
    // root its login lives under.
    const homes = {
      claude: { variable: 'CLAUDE_CONFIG_DIR', directory: path.join(options.home, '.claude') },
      codex: { variable: 'CODEX_HOME', directory: path.join(options.home, '.codex') },
      opencode: { variable: 'XDG_CONFIG_HOME', directory: path.join(options.home, '.local', 'share', 'opencode', 'config') },
    } satisfies Record<string, { readonly variable: string; readonly directory: string }>
    yield* fs.makeDirectory(bin, { recursive: true })
    yield* Effect.forEach(
      Object.entries(homes),
      ([kind, home]) =>
        Effect.gen(function* () {
          const shim = path.join(bin, kind)
          yield* fs.writeFileString(
            shim,
            `#!/bin/sh\n[ -n "\${${home.variable}}" ] || ${home.variable}="${home.directory}"\nexport ${home.variable}\nexec "${process.execPath}" "${fixture}" --as ${kind} --fixture '${profiles}' "$@"\n`,
          )
          yield* fs.chmod(shim, 0o755)
        }),
      { discard: true },
    )

    return bin
  })

/** The variables each official CLI reads to move its profile; a default-profile account runs without them. */
const profileVariables = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'COPILOT_HOME', 'VIBE_HOME']

/**
 * Runs everything after it against the fixture CLIs only: PATH holds `bin`, and no profile variable points at the
 * host's own login (the shims name theirs). A spawned CLI inherits this process's environment — a ConfigProvider would
 * not reach it — and the release puts every variable back.
 */
export const onlyOnPath = (bin: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const before = new Map<string, string | undefined>(['PATH', ...profileVariables].map(name => [name, process.env[name]]))
      for (const name of profileVariables) delete process.env[name]
      process.env.PATH = bin
      return before
    }),
    before =>
      Effect.sync(() => {
        for (const [name, value] of before) {
          if (value === undefined) delete process.env[name]
          else process.env[name] = value
        }
      }),
  )

/** `recordOutput`, written beside this app: `apps/cli/artifacts/<name>.txt`, the home of the app's own recordings. */
export const recordOutput = (options: Omit<RecordedOutput, 'directory'>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    return yield* recordOutputIn({ ...options, directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
  })
