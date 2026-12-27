import { defineOperation } from '@notrecode/kernel/operation'
import { ProcessesError, processStatuses, TerminalSize } from '@notrecode/processes/contracts'
import { Schema } from 'effect'

const mutates = 'Runs only when the person at this installation asked for it.'

/** A terminal's process name: `terminal:<thread or here>:<id>`, so `notre processes list` shows whose it is. */
// The pattern check comes first so the description lands on the field, not inside its `allOf` (`notre terminal input --help`).
const TerminalName = Schema.Trimmed.check(Schema.isPattern(/^terminal:/u), Schema.isNonEmpty(), Schema.isMaxLength(200)).annotate({
  description: 'The terminal, as `terminal.list` names it.',
})

/** One shell on a pseudo-terminal the processes supervisor owns: it outlives the page and the server that opened it. */
export const Terminal = Schema.Struct({
  name: Schema.String,
  /** The thread it belongs to (its workspace is its directory); `null` for one opened outside a thread. */
  thread: Schema.NullOr(Schema.String),
  cwd: Schema.String,
  status: Schema.Literals(processStatuses),
  pid: Schema.NullOr(Schema.Int),
  startedAt: Schema.Int,
})
export type Terminal = typeof Terminal.Type

/** Only the installation's owner opens, reads and types into a terminal: a shell is the whole machine. */
export class TerminalRefused extends Schema.TaggedError<TerminalRefused>()('TerminalRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const TerminalError = Schema.Union([TerminalRefused, ProcessesError])
export type TerminalError = typeof TerminalError.Type

export const terminalOpen = defineOperation({
  id: 'terminal.open',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Opens a login shell on a terminal of \`size\` in the thread's workspace (or \`cwd\`), owned by the processes supervisor so it survives page reloads and server restarts. With \`command\`, that shell runs the command and nothing else: the terminal ends when the command does, with its exit code. Owner only. ${mutates}`,
  input: Schema.Struct({
    thread: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))).annotate({
      description: 'The thread the terminal belongs to: it starts in that thread’s workspace and lists under it.',
    }),
    cwd: Schema.optionalKey(Schema.String).annotate({ description: 'Start here instead of the thread’s workspace.' }),
    key: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w-]{1,64}$/u))).annotate({
      description: 'Names this terminal within its thread (a panel passes its own id): opening the same key again returns the running shell.',
    }),
    size: TerminalSize,
    command: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65_536))).annotate({
      description: 'Run this instead of an interactive shell, as the terminal’s own process: `terminal.follow` says when it ended and with which exit code.',
    }),
  }),
  output: Terminal,
  error: TerminalError,
})

export const terminalList = defineOperation({
  id: 'terminal.list',
  kind: 'query',
  exposure: ['admin'],
  description: 'The terminals this installation runs or ran, newest first; `thread` keeps that thread’s. Owner only. Read-only.',
  input: Schema.Struct({ thread: Schema.optionalKey(Schema.String).annotate({ description: 'Only this thread’s terminals.' }) }),
  output: Schema.Array(Terminal),
  error: TerminalError,
})

export const terminalInput = defineOperation({
  id: 'terminal.input',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Types into a terminal: \`data\` is what a keyboard sends (\`\\r\` is Enter, \`\\u0003\` is Ctrl+C). Owner only. ${mutates}`,
  input: Schema.Struct({
    name: TerminalName,
    data: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65_536)).annotate({ description: 'The keys, as a terminal sends them.' }),
  }),
  output: Schema.Struct({}),
  error: TerminalError,
})

export const TerminalRunInput = Schema.Struct({
  thread: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({ description: 'The thread whose terminal runs it.' }),
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65_536)).annotate({
    description: 'The code, one command per line; Enter follows each line.',
  }),
  open: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      'The keys of the terminals it may go to, the preferred one first (a page passes the ones it shows); a terminal Run in terminal opened moments ago follows the given ones. Left out: a new terminal.',
  }),
  folder: Schema.optionalKey(Schema.String).annotate({
    description: 'Run it in this folder of the thread’s workspace (`` is its root); an absolute folder stays as it is. Left out: wherever the terminal is.',
  }),
})
export type TerminalRunInput = typeof TerminalRunInput.Type

export const terminalRun = defineOperation({
  id: 'terminal.run',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Runs code in a terminal of the thread, as if typed and followed by Enter: in the first of \`open\`, then a terminal it opened moments ago (only when \`open\` is given), whose shell is at its prompt and not taken (a half-typed line there is dropped with Ctrl+C). It waits for a taken one before trying the ones after it, and briefly for one that is starting or still settling when none is free; if a reused terminal does not come back it tries the next, and a new terminal only when none is free or \`open\` is left out. A terminal that runs something, or whose state cannot be read, is never typed into. Answers the terminal it went to. Owner only. ${mutates}`,
  input: TerminalRunInput,
  output: Schema.Struct({
    ...Terminal.fields,
    /** What `terminal.open` calls it within its thread: a panel opened on this key shows it. */
    key: Schema.String,
  }),
  error: TerminalError,
})

export const terminalResize = defineOperation({
  id: 'terminal.resize',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Sets a terminal's size in cells, as its panel does when it changes size. Owner only. ${mutates}`,
  input: Schema.Struct({ name: TerminalName, size: TerminalSize }),
  output: Schema.Struct({}),
  error: TerminalError,
})

export const TerminalEvent = Schema.Union([
  /** What the terminal printed: the replayed tail first, then each new chunk. `cursor` continues a later follow. */
  Schema.TaggedStruct('Output', { text: Schema.String, cursor: Schema.Int }),
  /**
   * What the shell runs in the foreground now (`npm`, `vim`), sent when it changes; empty once the shell is back at its
   * prompt. A panel asks before closing a terminal that runs something.
   */
  Schema.TaggedStruct('Running', { commands: Schema.Array(Schema.String) }),
  /** The shell is gone (exited, or stopped); nothing follows. */
  Schema.TaggedStruct('Ended', { status: Schema.Literals(processStatuses), exitCode: Schema.NullOr(Schema.Int) }),
])
export type TerminalEvent = typeof TerminalEvent.Type

export const terminalFollow = defineOperation({
  id: 'terminal.follow',
  kind: 'subscription',
  exposure: ['admin'],
  description:
    'Follows a terminal’s output byte for byte, escapes included: the recent screen first (or from `from`), then each new chunk, `Running` whenever what the shell runs in the foreground changes, then `Ended` once the shell is gone. Owner only.',
  input: Schema.Struct({
    name: TerminalName,
    from: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
      description: 'Continue after this `cursor` instead of replaying.',
    }),
  }),
  output: TerminalEvent,
  error: TerminalError,
})

export const terminalClose = defineOperation({
  id: 'terminal.close',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Closes a terminal: hangs up its shell and ends what it started. Its output stays readable with \`processes.logs\`. Owner only. ${mutates}`,
  input: Schema.Struct({ name: TerminalName }),
  output: Terminal,
  error: TerminalError,
})

export const terminalOperations = [terminalOpen, terminalList, terminalInput, terminalRun, terminalResize, terminalFollow, terminalClose] as const
