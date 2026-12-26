import { ChildProcess } from 'effect/process'
import { systemPath } from './node.ts'

/**
 * A system command whose output notrecode parses (`ps`, `sysctl`, `df`, `uptime`…). These programs print numbers and
 * dates in the language of whoever started them: under a French system `ps` says a process uses `1,4` percent and
 * `sysctl vm.loadavg` answers `{ 6,65 5,10 4,02 }`, which no parser here reads (2026-12-23: the Host page showed an
 * empty machine). So every one of them is started through here, with one fixed language.
 *
 * `C.UTF-8` rather than `C`: both print `1.4` and `Mon Dec 21`, but under plain `C` the macOS `ps` rewrites every
 * non-ASCII letter of a command line (`é` as `M-CM-)`), so a path with an accent would no longer match itself. A Linux
 * too old to know `C.UTF-8` falls back to `C`.
 *
 * They are found in the system folders too, whatever PATH this process was started with; a program earlier on the PATH wins.
 */
const env = { LC_ALL: 'C.UTF-8' }

const make = (command: string, args: ReadonlyArray<string>, options: ChildProcess.CommandOptions = {}) => {
  const asked = options.env?.['PATH']
  // A hidden (`Redacted`) value goes to the program as it is.
  const path = asked === undefined || typeof asked === 'string' ? systemPath(asked) : asked

  return ChildProcess.make(command, [...args], {
    ...options,
    env: { ...options.env, ...(path === undefined ? undefined : { PATH: path }), ...env },
    extendEnv: true,
  })
}

/** `env` alone is for a caller that spawns through a helper of its own and hands it an environment. */
export const ParsedCommand = { env, make }
