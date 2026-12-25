import { Effect, FileSystem, Path } from 'effect'
import { checkout } from './checkout.ts'

/**
 * A fixture profile, keyed by its directory's basename (`claude`, `codex`, `opencode`, or an account's id): whether it is
 * signed in, what Codex reports of its weekly window (percent used, reset in epoch seconds), and how much of Copilot's
 * monthly allowance is used.
 */
export interface FixtureProfiles {
  readonly [profile: string]: {
    readonly loggedIn: boolean
    /** The end of the sign-in, as `claude auth status --json` prints it. */
    readonly loginExpiresAt?: string
    readonly secondary?: number
    readonly resetsAtSeconds?: number
    readonly premiumUsed?: number
    readonly premiumLimit?: number
  }
}

/**
 * `opencode`, `claude` and `codex` as fixture CLIs on a PATH of their own. A command that probes a CLI by name (`notre
 * setup` asks `opencode auth list` whether a subscription is signed in) decides what it does from whatever the host
 * installed; these shims answer the drivers' own arguments from the same `fake-cli.mjs` the ai-accounts tests use.
 * An account on its CLI's default profile runs with no variable to move its home, so each shim names its own: the
 * fixture home's profile directory, never the machine's. `#!/bin/sh` with an absolute node keeps them runnable when
 * PATH holds nothing else. `copilot` joins them only when asked, so the other callers keep a machine without it. Returns
 * the directory to put on PATH (`onlyOnPath`).
 */
export const fixtureClis = Effect.fn('fixture clis')(function* (options: {
  readonly root: string
  readonly home: string
  readonly profiles: FixtureProfiles
  readonly copilot?: boolean
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const bin = path.join(options.root, 'bin')
  const fixture = path.join((yield* checkout).plugin('ai-accounts'), 'test', 'fixtures', 'fake-cli.mjs')
  const profiles = JSON.stringify(options.profiles)
  // The basename of each directory is the fixture profile's key; OpenCode's driver reads XDG_CONFIG_HOME, not the data
  // root its login lives under.
  const homes = {
    claude: { variable: 'CLAUDE_CONFIG_DIR', directory: path.join(options.home, '.claude') },
    codex: { variable: 'CODEX_HOME', directory: path.join(options.home, '.codex') },
    opencode: { variable: 'XDG_CONFIG_HOME', directory: path.join(options.home, '.local', 'share', 'opencode', 'config') },
    ...(options.copilot === true ? { copilot: { variable: 'COPILOT_HOME', directory: path.join(options.home, '.copilot') } } : {}),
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
