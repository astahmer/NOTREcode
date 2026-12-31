import { type CliHostSlot, cliHost, defineCliCommand, failure, Output } from '@notrecode/cli-plugin'
import { redactText } from '@notrecode/runtime-contracts/redaction'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Effect, FileSystem, Option, Ref, Schema } from 'effect'

/**
 * `notre logs`: the diagnostic log a long-lived process keeps on disk. The shared terminal server's daemon is the one file
 * the harness itself writes (`<home>/servers/<build>-<envKey>/server.log`, capped to its last 1 MiB at every start), so
 * that is what it reads; a process's output is this plugin's `notre processes logs <name>`. Every line goes through the
 * memory plugin's `redactText` before it is printed: a log is where a token ends up by accident, and the terminal is not
 * the place to learn it.
 *
 * The row is this plugin's, because reading a log is what `notre processes logs` does; which slots exist and where this
 * installation keeps them is the CLI's own knowledge, so the command reads them through `CliHost` (`home`, `serverSlots`)
 * and boots no profile: `notre logs` answers before any server runs.
 */

/** Lines a plain `notre logs` prints when `--lines` is omitted: a screenful of a long-running daemon. */
const defaultLines = 200

/** How often `-f` reads what was appended. The test clock drives it, so no case waits on the wall clock. */
const defaultIntervalMs = 500

/** Tokenized: a level line is logfmt (`level=warn`), so a line without one counts as `info`. */
const levelRank: ReadonlyMap<string, number> = new Map(Object.entries({ debug: 0, trace: 0, info: 1, warn: 2, error: 3, fatal: 4 }))

/** A level this build ranks; anything else (a level a plugin invented) counts as `info`. */
const rankOf = (level: string): number => levelRank.get(level) ?? 1

const levelOf = (line: string): number => {
  const found = /(?:^|\s)level=("?)(\w+)\1/u.exec(line)
  return found?.[2] === undefined ? 1 : rankOf(found[2])
}

/** The slots of this home, newest start first: the one a terminal would attach to is the one `notre logs` reads. */
const newestFirst = (slots: ReadonlyArray<CliHostSlot>) => slots.toSorted((left, right) => right.startedAt - left.startedAt)

/** The slots that left a log this run does not read: `notre logs` reads the newest start, and says so when it skips one. */
const unreadLogs = Effect.fn('unread logs')(function* (options: { readonly slots: ReadonlyArray<CliHostSlot>; readonly read: CliHostSlot }) {
  const fs = yield* FileSystem.FileSystem
  const candidates = options.slots.filter(slot => slot.directory !== options.read.directory)
  const exists = yield* Effect.forEach(candidates, slot => fs.exists(slot.log), { concurrency: 4 })

  return candidates.filter((_slot, index) => exists[index] === true)
})

const noServer = Effect.fn('no server')(function* (home: string) {
  const out = yield* Output
  yield* out.line(`No shared server for ${home}: nothing has started one there yet.`)
  yield* out.status(
    'hint: run `notre server status` to see this home’s slots, or `notre` once with `cli.sharedServer auto` to start one; `notre serve` logs to its own terminal.',
  )
})

/** What one read prints: the lines it keeps, redacted, above the wanted level. */
const readable = (options: { readonly text: string; readonly level: string | undefined }) => {
  const minimum = options.level === undefined ? 0 : rankOf(options.level)
  return options.text
    .split('\n')
    .filter(line => line !== '' && levelOf(line) >= minimum)
    .map(line => redactText(line).text)
}

/** The last `lines` lines of the file, or everything it holds when it is shorter. */
const tailOf = (options: { readonly text: string; readonly lines: number }) => {
  const kept = options.text.split('\n').filter(line => line !== '')
  return kept.slice(Math.max(0, kept.length - options.lines)).join('\n')
}

/** How many lines the text holds: the denominator of the summary a reader sees before the rows. */
const countLines = (text: string): number => text.split('\n').filter(line => line !== '').length

/** What this read shows, before the rows: how many lines, which filter kept them, and which daemon wrote them. */
const summaryLine = (options: { readonly total: number; readonly kept: number; readonly level: string | undefined; readonly slot: CliHostSlot }) =>
  options.level === undefined
    ? `${TextKit.plural({ count: options.total, one: 'line' })} · ${options.slot.build} pid ${options.slot.pid}`
    : `${options.kept} of ${TextKit.plural({ count: options.total, one: 'line' })} at or above ${options.level} · ${options.slot.build} pid ${options.slot.pid}`

/** Nothing to print: name the flag or the command that fills the view instead of leaving a blank screen. */
const emptyHint = (options: { readonly total: number; readonly kept: number; readonly level: string | undefined }): string | undefined => {
  if (options.kept > 0) return undefined
  if (options.total === 0)
    return 'hint: the log is empty so far: it fills on the next start (`notre server restart`), or read it as it grows with `notre logs -f`.'
  return `hint: nothing at or above ${options.level ?? 'info'}: ${TextKit.plural({ count: options.total, one: 'line' })} ${options.total === 1 ? 'is' : 'are'} below it. Add \`--level info\` (or drop \`--level\`) to read ${options.total === 1 ? 'it' : 'them all'}.`
}

/** `-f`: print what the daemon appends until the file goes away, one poll per interval. */
const followFile = Effect.fn('follow file')(function* (options: {
  readonly file: string
  readonly offset: number
  readonly level: string | undefined
  readonly intervalMs: number
}) {
  const fs = yield* FileSystem.FileSystem
  const out = yield* Output
  const offset = yield* Ref.make({ seen: options.offset, pending: '' })
  while (true) {
    yield* Effect.sleep(options.intervalMs)
    const current = yield* Ref.get(offset)
    const text = yield* fs.readFileString(options.file).pipe(Effect.option)
    if (Option.isNone(text)) return yield* out.status('[the shared server is gone: its log file was removed]')
    if (text.value.length <= current.seen) continue
    const chunk = `${current.pending}${text.value.slice(current.seen)}`
    const complete = chunk.split('\n')
    const pending = complete.pop() ?? ''
    yield* Ref.set(offset, { seen: text.value.length, pending })
    for (const line of readable({ text: complete.join('\n'), level: options.level })) yield* out.line(line)
  }
})

export interface LogsOptions {
  /** Lines from the end (default 200). */
  readonly lines?: number | undefined
  readonly follow: boolean
  /** `warn` or `error`: drops the lines below it. */
  readonly level?: string | undefined
}

/** `notre logs`: the shared server's redacted tail. */
const logs = Effect.fn('cli logs')(function* (options: LogsOptions) {
  const fs = yield* FileSystem.FileSystem
  const out = yield* Output
  const host = yield* cliHost
  const lines = options.lines ?? defaultLines
  const home = yield* host.home
  if (home === undefined)
    return yield* failure(
      'No installation home: neither NOTRECODE_HOME nor HOME is set.',
      'Set NOTRECODE_HOME to the folder `notre` keeps its state in, then run `notre logs` again.',
      'missing_required',
    )
  const slots = newestFirst(yield* host.serverSlots)
  const slot = slots[0]
  if (slot === undefined) return yield* noServer(home)
  const exists = yield* fs.exists(slot.log)
  if (!exists)
    return yield* Effect.gen(function* () {
      yield* out.line(`No log for ${home}’s shared server (${slot.build}, pid ${slot.pid}) yet.`)
      yield* out.status('hint: it writes its log on the next start: run `notre server restart`, or `notre server status` to see the slots of this home.')
    })
  const text = yield* fs
    .readFileString(slot.log)
    .pipe(
      Effect.mapError(() =>
        failure(
          `Could not read ${slot.log}.`,
          'Run `notre server status` to see this home’s slots, or check the file’s permissions; the daemon writes it on its next start.',
          'invalid_value',
        ),
      ),
    )
  const tail = tailOf({ text, lines })
  const kept = readable({ text: tail, level: options.level })
  const total = countLines(tail)
  // The counts and the file come first, so a reader knows what the rows below are before reading them.
  yield* out.status(summaryLine({ total, kept: kept.length, level: options.level, slot }))
  yield* out.status(`[${slot.log}]`)
  for (const line of kept) yield* out.line(line)
  const empty = emptyHint({ total, kept: kept.length, level: options.level })
  if (empty !== undefined) yield* out.status(empty)
  const unread = yield* unreadLogs({ slots, read: slot })
  if (unread.length > 0)
    yield* out.status(
      `hint: ${TextKit.plural({ count: unread.length, one: 'older shared server slot' })} not read: this reads the newest start, and \`notre server status\` lists every slot of this home.`,
    )
  if (!options.follow) return
  // Follow from where the printed tail ended, so no line is printed twice.
  return yield* followFile({ file: slot.log, offset: text.length, level: options.level, intervalMs: defaultIntervalMs })
})

/**
 * `notre logs`: this home's shared server log, redacted. `boot: 'none'` because the file is on this machine and needs no
 * profile: the command reads this installation through `CliHost` alone, so it answers before a server has ever run.
 */
export const logsCommand = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({
    lines: Schema.optionalKey(Schema.Int.annotate({ description: 'Lines from the end (default 200).' })),
    follow: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Keep printing what the log appends until the server stops.' })),
    level: Schema.optionalKey(Schema.String.annotate({ description: 'Minimum level: warn drops info, error keeps only errors.' })),
  }),
  // `-f` is the spelling every reader of a log already types, and the parity baseline of `notre logs` records it.
  flagAliases: { follow: ['f'] },
  prepare: () => Effect.succeed({ boot: 'none' as const, value: undefined }),
  run: ({ flags }) => logs({ lines: flags.lines, follow: flags.follow ?? false, level: flags.level }),
})
