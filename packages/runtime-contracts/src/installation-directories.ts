import { Config, Effect, Option, type Path } from 'effect'

/**
 * Where a person's files live, resolved the way each operating system lays them out. Every default this installation
 * ships that names a directory under a person's home goes through this module: a literal `~/.config/notrecode` or a
 * `~/Library/Application Support/...` written into a plugin default is wrong on the two other systems, and a literal
 * `~` is wrong everywhere the home is not a shell's `${HOME}`.
 *
 * The rules:
 *
 * 1. An explicit variable wins on every platform: `NOTRECODE_CONFIG_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`,
 *    `XDG_CACHE_HOME`, `APPDATA`, `LOCALAPPDATA`. A developer who exports XDG on macOS means it (Home Manager and Nix
 *    shells do), and the tools they read were laid out there.
 * 2. Linux (and every other unix) falls back to `~/.config`, `~/.local/share` and `~/.cache`.
 * 3. macOS falls back to `~/Library/Application Support` and `~/Library/Caches`.
 * 4. Windows falls back to `%APPDATA%` and `%LOCALAPPDATA%`, and finds the home in `USERPROFILE` when `HOME` is absent.
 * 5. A missing home resolves nothing rather than guessing another machine's layout: the caller names the setup step.
 *
 * Another program's own home comes from `harnessesOf`, which puts that program's documented variable first and keeps its
 * documented default in one table. A plugin reads a harness's home there; it never writes the folder name itself.
 */
interface PlatformDirectoriesInput {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly platform: string
  readonly path: Path.Path
}

/** The directories, each `undefined` when the environment does not name one. */
interface PlatformDirectories {
  /** `HOME`, else `USERPROFILE` on Windows. */
  readonly home: string | undefined
  /** Where an application keeps its settings: `XDG_CONFIG_HOME`, `~/Library/Application Support`, `%APPDATA%`. */
  readonly config: string | undefined
  /** Where it keeps data it did not write by hand: `XDG_DATA_HOME`, `~/Library/Application Support`, `%LOCALAPPDATA%`. */
  readonly data: string | undefined
  /** Where it keeps what it can regenerate: `XDG_CACHE_HOME`, `~/Library/Caches`, `%LOCALAPPDATA%`. */
  readonly cache: string | undefined
}

/** The first variable that holds something: an empty value is how a shell clears one, so it counts as unset. */
const variableOf = (env: Readonly<Record<string, string | undefined>>, names: ReadonlyArray<string>): string | undefined => {
  for (const name of names) {
    const value = env[name]?.trim()
    if (value !== undefined && value !== '') return value
  }
  return undefined
}

const inHome = (input: { readonly home: string | undefined; readonly path: Path.Path }, ...segments: ReadonlyArray<string>): string | undefined =>
  input.home === undefined ? undefined : input.path.join(input.home, ...segments)

/** `darwin`, `win32`, and everything else: the three layouts this installation resolves. */
const family = (platform: string): 'darwin' | 'win32' | 'unix' => (platform === 'darwin' ? 'darwin' : platform === 'win32' ? 'win32' : 'unix')

/** Every variable these resolvers read: what a caller has to look up to build their `env`. */
const directoryVariables: ReadonlyArray<string> = [
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'NOTRECODE_CONFIG_HOME',
  'DSH_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'OPENCODE_DATA_HOME',
  'PI_HOME',
  'COPILOT_HOME',
  'VIBE_HOME',
  'COMMAND_CODE_HOME',
  'DSHFILES_HOME',
]

/**
 * A person's directories and this installation's place among them. One class, because a second module resolving a home
 * is how the same assumption gets baked in twice.
 */
/** Each harness's home, each `undefined` when neither its variable nor a person's home is known. */
export class InstallationDirectories {
  /**
   * Those variables, read through Effect's `Config`, so a caller's `ConfigProvider` (a scratch home in a test, a unit's
   * `Environment=`) reaches the resolvers instead of the process environment behind them.
   */
  static readonly environment: Effect.Effect<Readonly<Record<string, string | undefined>>> = Effect.gen(function* () {
    const pairs = yield* Effect.forEach(
      directoryVariables,
      name =>
        Effect.map(Config.option(Config.String(name)).pipe(Effect.orElseSucceed(() => Option.none())), value => [name, Option.getOrUndefined(value)] as const),
      { concurrency: 'unbounded' },
    )

    return Object.fromEntries(pairs)
  })

  /** A person's directories, from the environment and the platform. */
  static readonly platformOf = (input: PlatformDirectoriesInput): PlatformDirectories => {
    const home = variableOf(input.env, ['HOME', 'USERPROFILE'])
    const at = { home, path: input.path }
    if (family(input.platform) === 'darwin') {
      const support = inHome(at, 'Library', 'Application Support')
      return {
        home,
        config: variableOf(input.env, ['XDG_CONFIG_HOME', 'APPDATA']) ?? support,
        data: variableOf(input.env, ['XDG_DATA_HOME', 'LOCALAPPDATA']) ?? support,
        cache: variableOf(input.env, ['XDG_CACHE_HOME', 'LOCALAPPDATA']) ?? inHome(at, 'Library', 'Caches'),
      }
    }
    if (family(input.platform) === 'win32') {
      const local = variableOf(input.env, ['LOCALAPPDATA']) ?? inHome(at, 'AppData', 'Local')
      return { home, config: variableOf(input.env, ['APPDATA']) ?? inHome(at, 'AppData', 'Roaming'), data: local, cache: local }
    }
    return {
      home,
      config: variableOf(input.env, ['XDG_CONFIG_HOME']) ?? inHome(at, '.config'),
      data: variableOf(input.env, ['XDG_DATA_HOME']) ?? inHome(at, '.local', 'share'),
      cache: variableOf(input.env, ['XDG_CACHE_HOME']) ?? inHome(at, '.cache'),
    }
  }

  /**
   * This installation's own config directory: `NOTRECODE_CONFIG_HOME` (a scratch home in a test, or a shared folder on a
   * server), else the platform config directory plus `notrecode`. It holds the global instruction files, so a default that
   * named a product other than this one would load another harness's instructions into every thread.
   */
  static readonly configOf = (input: PlatformDirectoriesInput): string | undefined => {
    const explicit = variableOf(input.env, ['NOTRECODE_CONFIG_HOME'])
    if (explicit !== undefined) return input.path.resolve(explicit)
    const config = InstallationDirectories.platformOf(input).config
    return config === undefined ? undefined : input.path.join(config, 'notrecode')
  }

  /**
   * Each other harness's home: its documented variable first, then its documented default under the person's home.
   * OpenCode keeps its data and its config under the XDG data and config directories on every OS, macOS and Windows
   * included (its `packages/util/src/global-roots.ts`), so neither default follows the platform layout.
   */
  static readonly harnessesOf = (input: PlatformDirectoriesInput) => {
    const directories = InstallationDirectories.platformOf(input)
    const at = { home: directories.home, path: input.path }
    return {
      dsh: variableOf(input.env, ['DSH_HOME']) ?? inHome(at, '.dsh'),
      claude: variableOf(input.env, ['CLAUDE_CONFIG_DIR']) ?? inHome(at, '.claude'),
      codex: variableOf(input.env, ['CODEX_HOME']) ?? inHome(at, '.codex'),
      opencode:
        variableOf(input.env, ['OPENCODE_DATA_HOME']) ??
        inHome({ home: variableOf(input.env, ['XDG_DATA_HOME']) ?? inHome(at, '.local', 'share'), path: input.path }, 'opencode'),
      opencodeConfig: inHome({ home: variableOf(input.env, ['XDG_CONFIG_HOME']) ?? inHome(at, '.config'), path: input.path }, 'opencode'),
      pi: variableOf(input.env, ['PI_HOME']) ?? inHome(at, '.pi'),
      // The shared agent folder (skills other harnesses symlink in); no documented variable.
      agents: inHome(at, '.agents'),
      copilot: variableOf(input.env, ['COPILOT_HOME']) ?? inHome(at, '.copilot'),
      vibe: variableOf(input.env, ['VIBE_HOME']) ?? inHome(at, '.vibe'),
      // Antigravity CLI keeps its sign-in under the person's home; no variable moves it but `HOME` itself.
      antigravity: inHome(at, '.gemini', 'antigravity-cli'),
      commandcode: variableOf(input.env, ['COMMAND_CODE_HOME']) ?? inHome(at, '.commandcode'),
      // A source checkout of dshfiles, not an installed harness: `DSHFILES_HOME` names another one, and the default is
      // where `add-reference-repository` puts a reference repository.
      dshfiles: variableOf(input.env, ['DSHFILES_HOME']) ?? inHome(at, 'dev', 'dshfiles'),
    }
  }
}
