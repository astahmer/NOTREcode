import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { shellGuard, shellRun } from '@notrecode/tools-core/contracts'
import { Effect } from 'effect'
import { shellSegmentsOf } from './shell-segments.ts'

/**
 * TypeScript 7's `tsc` is a Go binary whose heap grows until the machine runs out: an agent's whole-repository
 * `npx tsc -p tsconfig.json` reached 15 to 21 GB on the orchestrator several times. Go honours `GOMEMLIMIT`, so a shell
 * command that starts `tsc` without it on the same command is refused before it spawns, with the capped form to run.
 */

const wrappers = new Set(['sudo', 'command', 'exec', 'env', 'time', 'nice', 'nohup'])
const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/u
const memoryLimit = /^GOMEMLIMIT=\d+[KMGT]iB$/u
/** Package runners whose later word may name the binary: `npx tsc`, `pnpm -C dir exec tsc`, `yarn tsc`. */
const runners = new Set(['npx', 'bunx', 'pnpx', 'pnpm', 'yarn', 'npm'])
const harmless = new Set(['--version', '-v', '--help', '-h', '--init', '--showConfig'])
const programOf = (token: string): string => token.split(/[\\/]/u).at(-1) ?? token

/** The words after `tsc` when a segment starts it, directly or through a package runner (`npx tsc`, `pnpm exec tsc`). */
const tscArgumentsOf = (words: ReadonlyArray<string>): ReadonlyArray<string> | undefined => {
  const [program, ...rest] = words
  if (program === undefined) return undefined
  const name = programOf(program)
  if (name === 'tsc') return rest
  if (!runners.has(name)) return undefined
  const at = rest.findIndex(word => programOf(word) === 'tsc')
  return at < 0 ? undefined : rest.slice(at + 1)
}

/** The first segment that starts an uncapped `tsc`, or `undefined` when every `tsc` on the line carries `GOMEMLIMIT`. */
export const uncappedTscOf = (command: string): string | undefined => {
  let exported = false
  for (const { segment, words } of shellSegmentsOf(command)) {
    const tokens = [...words]
    if (tokens[0] === 'export' && tokens.slice(1).some(word => memoryLimit.test(word))) exported = true
    let capped = exported
    while (tokens.length > 0) {
      const first = tokens[0]
      if (first === undefined) break
      if (memoryLimit.test(first)) capped = true
      if (first === 'timeout') tokens.splice(0, 2)
      else if (wrappers.has(first) || assignment.test(first)) tokens.shift()
      else break
    }
    const args = tscArgumentsOf(tokens)
    if (args === undefined || capped || args.some(arg => harmless.has(arg))) continue
    return segment.slice(0, 120)
  }
  return undefined
}

const refusal = (segment: string): string =>
  `\`${segment}\` starts tsc without a heap limit; TypeScript 7's tsc has grown past 15 GB on this machine. Prefix it with \`GOMEMLIMIT=4GiB\` and scope it to one package (\`-p plugins/<name>\`), or run \`node --run typecheck\`.`

const verdictOf = (command: string) => {
  const segment = uncappedTscOf(command)
  return Effect.succeed(segment === undefined ? Verdict.allow : Verdict.deny(refusal(segment)))
}

/** On `shell.run` and on `shell.guard`, the hook a launched Claude Code or Codex session runs before its own shell tool. */
export const tscMemoryGuardContributions = [
  whenLoaded(contribute(shellRun).admit({ name: 'tsc-memory-guard', guard: input => verdictOf(input.command) })),
  whenLoaded(
    contribute(shellGuard).admit({
      name: 'tsc-memory-guard',
      guard: input => (input._tag === 'Claim' ? verdictOf(input.command) : Effect.succeed(Verdict.allow)),
    }),
  ),
]
