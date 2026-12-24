import { ChildProcess } from 'effect/process'

/**
 * jj asks for the terminal's width each time it starts. With no terminal on its output (every jj notrecode reads) it
 * runs `tput cols` and `tput lines` to find out, so one jj is three processes (macOS, 2026-12-24: 54 `tput` in 40 s
 * with 19 agents). A width in `COLUMNS` answers it first; 80 is what `tput` says without a terminal, so the text stays the same.
 */
const width = '80'

const isJj = (command: string) => command === 'jj' || command.endsWith('/jj')

/** The same command, with a width for a jj whose output is read; one that draws on the person's terminal asks it itself. */
const set = (command: ChildProcess.Command): ChildProcess.Command => {
  if (!ChildProcess.isStandardCommand(command)) return command
  const { options } = command
  if (!isJj(command.command) || options.stdout === 'inherit' || options.env?.['COLUMNS'] !== undefined) return command

  return ChildProcess.make(command.command, [...command.args], {
    ...options,
    env: { COLUMNS: width, ...options.env },
    // With no environment of its own the command had the inherited one, and keeps it.
    extendEnv: options.env === undefined ? true : options.extendEnv,
  })
}

export const JjWidth = { set }
