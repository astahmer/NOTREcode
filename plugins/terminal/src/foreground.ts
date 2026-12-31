/* oxlint-disable antislop/no-export-bag -- pure readers of what ps and stty print, which the shell reader, the bench and the tests import together; a namespace class would only wrap them. */
/**
 * What a terminal's shell runs in the foreground now, read from `ps`: one `ps -p` row answers the common case, while
 * the shell holds the foreground itself, and only another group holding it needs the whole `ps -A -o pid=,pgid=,tpgid=,tty=,comm=`
 * table, to name the commands of the terminal's foreground process group. A shell at its prompt owns the foreground;
 * `npm run dev` started from it takes it. Background commands and prompt helpers (a `&` job, a git-status daemon) live in
 * other groups, so they never count, which a "has child processes" test would get wrong.
 */
export interface PsRow {
  readonly pid: number
  readonly pgid: number
  readonly tpgid: number
  readonly tty: string
  readonly command: string
}

export const psRowOf = (line: string): PsRow | undefined => {
  const match = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.+?)\s*$/u.exec(line)
  if (match === null) return undefined
  const [, pid, pgid, tpgid, tty, command] = match
  if (pid === undefined || pgid === undefined || tpgid === undefined || tty === undefined || command === undefined) return undefined
  return { pid: Number(pid), pgid: Number(pgid), tpgid: Number(tpgid), tty, command: command.slice(command.lastIndexOf('/') + 1).replace(/^-/u, '') }
}

/** A terminal control name missing: `?` on Linux, `??` on macOS, when the process has no controlling terminal. */
const hasTty = (tty: string) => tty !== '?' && tty !== '??'

const shellRowIn = (table: string, shell: number): PsRow | undefined => {
  const row = table
    .split('\n')
    .flatMap(line => psRowOf(line) ?? [])
    .find(row => row.pid === shell)
  if (row === undefined || row.tpgid <= 0 || !hasTty(row.tty)) return undefined
  return row
}

export interface Foreground {
  /** The command at the shell's own pid: after `exec tmux`, `ssh` or `python3`, it is no longer the shell. */
  readonly shell: string
  /** The commands that hold the foreground, once each; empty while the shell holds it itself. */
  readonly commands: ReadonlyArray<string>
  /** The shell's terminal under `/dev`: `ttys003` on macOS, `pts/3` on Linux. */
  readonly tty: string
}

/** `undefined`: the table does not say (the shell is not in it, or has no terminal), which is not "at its prompt". */
export const foregroundOf = (options: { readonly table: string; readonly shell: number }): Foreground | undefined => {
  const shell = shellRowIn(options.table, options.shell)
  if (shell === undefined) return undefined
  if (shell.tpgid === shell.pgid) return { shell: shell.command, commands: [], tty: shell.tty }
  const rows = options.table.split('\n').flatMap(line => psRowOf(line) ?? [])
  return {
    shell: shell.command,
    commands: [...new Set(rows.filter(row => row.pgid === shell.tpgid).map(row => row.command))],
    tty: shell.tty,
  }
}

/** What one `ps -p` row of the shell says: the shell holds the foreground itself, another group holds it, or nothing. */
export type ShellForeground = { readonly kind: 'own'; readonly foreground: Foreground } | { readonly kind: 'other' } | { readonly kind: 'unknown' }

/** Reads one `ps -p` row of the shell without listing every process, when the row can answer on its own. */
export const shellForegroundOf = (options: { readonly row: string; readonly shell: number }): ShellForeground => {
  const shell = shellRowIn(options.row, options.shell)
  if (shell === undefined) return { kind: 'unknown' }
  if (shell.tpgid === shell.pgid) return { kind: 'own', foreground: { shell: shell.command, commands: [], tty: shell.tty } }
  return { kind: 'other' }
}

/** The shell's `ps` row and its terminal's modes, as `atPrompt`'s one `sh -c` program prints them. */
export interface PromptProbe {
  readonly row: string
  readonly modes: string
}

/** One line for the shell's `ps` row, then the rest is `stty -a`; nothing when no row came first. */
export const promptProbeOf = (output: string): PromptProbe | undefined => {
  const newline = output.indexOf('\n')
  if (newline < 0) return undefined
  const row = output.slice(0, newline)
  if (row.trim() === '') return undefined
  return { row, modes: output.slice(newline + 1) }
}

/** How a shell's own prompt shows in `stty -a`; a shell not in the table has the default. */
interface ShellRead {
  /** `required`: `isig` must be on; `any`: may be off while the shell reads a line. */
  readonly isig: 'required' | 'any'
  /** `refused`: `lnext = ^V` rules the modes out; `with -iexten`: `^V` counts only once `iexten` is off. */
  readonly caretV: 'refused' | 'with -iexten'
}

const defaultRead: ShellRead = { isig: 'required', caretV: 'refused' }

/** Only the shells whose prompt differs from `defaultRead`: `ksh` and `mksh` may show `-isig`; `fish` may keep `lnext = ^V`. */
const promptRead = (shell: string): Partial<ShellRead> => {
  switch (shell) {
    case 'ksh':
    case 'mksh':
      return { isig: 'any' }
    case 'fish':
      return { caretV: 'with -iexten' }
    case 'nu':
    case 'elvish':
      return { isig: 'any', caretV: 'with -iexten' }
    default:
      return {}
  }
}

/**
 * Whether a shell that holds the foreground is reading a command line, from its terminal's `stty -a` and its name: always
 * `-icanon` and `-echo`, then what that shell's own prompt shows (`promptRead` above). `-iexten` alone no longer counts for a
 * line-editor shell, because a raw-mode program the start file runs shares the shell's process group and `cfmakeraw` turns
 * `isig` and `iexten` off while leaving `lnext = ^V`. A shell's own one-key question (`read -q`) turns `echo` back on, and a
 * silent one (`read -s`) sets `lnext` to `^V`. `-echoe` is never on at a prompt, except for `nu` and `elvish`, which read
 * keys in raw mode and are told apart by their name. A shell without a line editor (`dash`) never says, so it never counts.
 */
export const readsKeys = (modes: string, shell: string): boolean => {
  if (!/(?:^|\s)-icanon\b/u.test(modes) || !/(?:^|\s)-echo\b/u.test(modes)) return false
  const read: ShellRead = { ...defaultRead, ...promptRead(shell) }
  const rawKeys = read.isig === 'any' && read.caretV === 'with -iexten'
  if (!rawKeys && /(?:^|\s)-echoe\b/u.test(modes)) return false
  if (read.isig === 'required' && !/(?:^|\s)isig\b/u.test(modes)) return false
  const caretV = /\blnext\s*=\s*\^V\b/u.test(modes)
  if (read.caretV === 'refused' && caretV) return false
  if (read.caretV === 'with -iexten' && caretV && !/(?:^|\s)-iexten\b/u.test(modes)) return false

  return true
}
