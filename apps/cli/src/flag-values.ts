import type { ContributedParsers } from './contributed.ts'
import { leadingSettings } from './exposed/load.ts'

/**
 * The flags this CLI declares for every command, whatever the command is: the settings a person may put before the command
 * words (`leadingSettings`: `--json`, `--quiet`/`-q`, `--no-color`), the two `GlobalFlag.Setting`s every command carries
 * (`--verbose`, `--safe`, `cli.ts`), the leading `--profile`, and effect's built-ins `--help`/`-h` and `--version`. A new
 * global setting belongs here too, or its neighbour could be read as a value.
 */
const globalFlags: ReadonlySet<string> = new Set([
  ...leadingSettings,
  '--quiet',
  '--no-quiet',
  '--json',
  '--no-json',
  '--no-color',
  '--verbose',
  '--no-verbose',
  '--safe',
  '--no-safe',
  '--profile',
  '--help',
  '-h',
  '--version',
])

/** The command these words name, as far as its syntax goes: the longest declared route they spell (`servers add vps …` →
 * `servers add`). A hand-written command declares no syntax here, so its argv is joined by the global set alone. */
const routeOf = (words: ReadonlyArray<string>, parsers: ContributedParsers) => {
  for (let length = words.length; length > 0; length -= 1) {
    const parsed = parsers.get(words.slice(0, length).join(' '))
    if (parsed !== undefined) return parsed
  }

  return undefined
}

/**
 * The word a flag takes, or `undefined` when it takes none: nothing follows, the word is no flag, or the word is a flag
 * itself — one this command declares (every `--name`, its `--no-` form and each alias, booleans included) or one every
 * command answers to (`--json`, `--help`, `--version`…). `notre x --title --dry-run` stays the usage error it was, and
 * `-` (stdin) and `--` (the prompt delimiter) stay as typed.
 */
const valueOf = (next: string | undefined, declared: ReadonlySet<string>): string | undefined =>
  next === undefined || !next.startsWith('-') || next === '-' || next === '--' || declared.has(next) ? undefined : next

/**
 * A flag's value joined onto its flag when it starts with a dash: `--code -Abc` becomes `--code=-Abc`. effect/cli reads any
 * word starting with a dash as flags, so `-Abc` arrived as `-A`, `-b`, `-c` and the value never reached its flag; a value
 * whose first letters held `h` set the help flag instead, so `notre servers add … --code -h…` printed the command's help
 * and exited 0 without pairing anything (a pairing code, main check 2026-12-22). A one-time code, a token or a title is
 * data, not flags: the flag that declares a value takes the next word whole, in the spelling the lexer already reads as one
 * word — unless that word is a flag this command or the CLI declares, which stays a flag. Nothing after a bare `--` is
 * touched: that is the prompt, exactly as typed.
 */
export const withFlagValues = (options: {
  readonly args: ReadonlyArray<string>
  /** The command words the argv spells, aliases expanded (`servers add`). */
  readonly words: ReadonlyArray<string>
  readonly parsers: ContributedParsers
}): ReadonlyArray<string> => {
  const route = routeOf(options.words, options.parsers)
  const values = route?.values ?? new Set<string>()
  const declared: ReadonlySet<string> = route === undefined ? globalFlags : new Set([...globalFlags, ...route.declared])
  const joined: Array<string> = []
  for (let index = 0; index < options.args.length; index += 1) {
    const arg = options.args[index] ?? ''
    // The prompt starts here: `notre chat -- --code -abc` asks for the words as typed, never for a joined value.
    if (arg === '--') return [...joined, ...options.args.slice(index)]
    const name = arg.startsWith('--') && !arg.includes('=') ? arg.slice(2) : undefined
    const value = name !== undefined && values.has(name) ? valueOf(options.args[index + 1], declared) : undefined
    if (value === undefined) {
      joined.push(arg)
      continue
    }
    joined.push(`${arg}=${value}`)
    index += 1
  }

  return joined
}
