import { type ColorDepth, detectColorDepth } from './render/style.ts'

export interface TuiArguments {
  /** A server (`notre serve`) to drive instead of the local runtime. */
  readonly url: string | undefined
  /** Read from the environment variable `--token-env` names (default `NOTRECODE_TOKEN`), never from argv, so `ps` never shows it. */
  readonly token: string | undefined
  readonly home: string | undefined
  readonly project: string | undefined
  /** `--color`, else what `NO_COLOR`, `COLORTERM` and `TERM` say. */
  readonly color: ColorDepth
  /** `--mouse` / `--no-mouse`; undefined leaves it to `tui.mouse` and the terminal (`mouseEnabled`). */
  readonly mouse: boolean | undefined
  /** `--hot`: serve this checkout's screen modules through Vite, so a save becomes a candidate for the running loop. */
  readonly hot: boolean
  readonly measure: boolean
}

/** Terminals known not to speak xterm mouse reporting: their input would fill with stray `[<0;3;4M` text. */
const noMouseTerms = /^(?:dumb|linux|vt\d+|cons\d+)$/u

/**
 * Whether the TUI turns on SGR mouse reporting: the flag, else the `tui.mouse` setting, else on, and never on a terminal
 * that cannot report it (`TERM` dumb, the Linux console, VT100-style terminals).
 */
export const mouseEnabled = (options: {
  readonly flag: boolean | undefined
  readonly setting: boolean | undefined
  readonly env: Readonly<Record<string, string | undefined>>
}): boolean => {
  const term = options.env['TERM'] ?? ''
  if (noMouseTerms.test(term)) return false
  return options.flag ?? options.setting ?? true
}

export type Parsed =
  | { readonly _tag: 'Run'; readonly options: TuiArguments }
  | { readonly _tag: 'Help' }
  | { readonly _tag: 'Invalid'; readonly message: string }

export const usage = `NOTREcode TUI

  notre tui [--url <server>] [--token-env NAME] [--home DIR] [--project DIR]
          [--color auto|truecolor|256|16|none] [--[no-]mouse] [--hot] [--measure]

  --url        drive this machine's own server or one \`notre servers add\` paired, never another address
               (a pairing supplies its own token; a plain \`notre serve\` takes $NOTRECODE_TOKEN or --token-env)
  --color      color depth; auto reads NO_COLOR, COLORTERM and TERM
  --no-mouse   no mouse reporting (default on, \`tui.mouse\`): plain drag selects text;
               with it on, shift+drag selects (option+drag in iTerm2, fn+drag in Terminal.app)
  --hot        serve this checkout's screen modules through Vite: saving one swaps it in, keeping state
  --measure    draw until connected, print startup timings as JSON on stderr, exit`

const colorDepths: ReadonlyArray<string> = ['truecolor', '256', '16', 'none']

const isColorDepth = (value: string): value is ColorDepth => colorDepths.includes(value)

/** Parses `notre tui` flags. Unknown flags are an error that names the flag and shows the usage. */
export const parseArguments = (argv: ReadonlyArray<string>, env: Readonly<Record<string, string | undefined>>): Parsed => {
  let url: string | undefined
  let tokenEnv = 'NOTRECODE_TOKEN'
  let home: string | undefined
  let project: string | undefined
  let color: ColorDepth | undefined
  let mouse: boolean | undefined
  let hot = false
  let measure = false
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index] ?? ''
    const value = () => {
      index += 1
      return argv[index]
    }
    switch (flag) {
      case '-h':
      case '--help':
        return { _tag: 'Help' }
      case '--mouse':
        mouse = true
        continue
      case '--no-mouse':
        mouse = false
        continue
      case '--hot':
        hot = true
        continue
      case '--measure':
        measure = true
        continue
      case '--url':
      case '--token-env':
      case '--home':
      case '--project':
      case '--color': {
        const given = value()
        if (given === undefined || given.startsWith('--')) return { _tag: 'Invalid', message: `${flag} needs a value.` }
        if (flag === '--url') url = given
        if (flag === '--token-env') tokenEnv = given
        if (flag === '--home') home = given
        if (flag === '--project') project = given
        if (flag === '--color') {
          if (!isColorDepth(given) && given !== 'auto') return { _tag: 'Invalid', message: `--color takes auto, truecolor, 256, 16 or none, not ${given}.` }
          // `auto` asks the terminal's own answer again: it clears an earlier depth, so the last `--color` wins.
          color = given === 'auto' ? undefined : given
        }
        continue
      }
      default:
        return { _tag: 'Invalid', message: `Unknown argument ${flag}.` }
    }
  }
  const token = env[tokenEnv]
  if (url !== undefined && (token === undefined || token === ''))
    return {
      _tag: 'Invalid',
      message: `--url needs a token: set ${tokenEnv} to a token from the server's server.tokens (or name another variable with --token-env).`,
    }
  return { _tag: 'Run', options: { url, token, home, project, color: color ?? detectColorDepth(env), mouse, hot, measure } }
}
