import { parseCLI } from 'vitest/node'

/**
 * A run of the whole `system` project starts hundreds of servers, browsers and daemons: on a laptop that also hosts
 * agent threads it pinned the load near 50 for hours and stalled every other thread (owner, 2026-12-16). Outside CI it
 * is refused; name the files to run, or shard it on the fleet with `node --run test:remote -- system <files>`.
 *
 * A run of the whole `unit` project is refused too where a fleet is configured (2026-12-23): a flag that swallowed the
 * file name (`--experimental.fsModuleCache <file>`) started all 3,000 files on the machine that hosts the agents.
 */

interface RunShape {
  readonly projects: ReadonlyArray<string>
  readonly filters: ReadonlyArray<string>
  readonly sharded: boolean
  readonly changed: boolean
}

/**
 * knip loads `vitest.config.ts` to learn its entry files and runs no test: a refusal there reads as unused files, and a
 * place in the heavy queue (`tooling/heavy-queue`) as a hang or as a line in the middle of its JSON report.
 */
const onlyReadsConfig = (argv: ReadonlyArray<string>) => /[\\/]knip[\\/]/u.test(argv[1] ?? '')

/** What a `vitest` command line asks for, as Vitest itself parses it: a flag that takes a value also takes a file name. */
const shapeOf = (argv: ReadonlyArray<string>): RunShape => {
  if (onlyReadsConfig(argv)) return { projects: [], filters: ['knip'], sharded: false, changed: false }
  const { filter, options } = parseCLI(['vitest', ...argv.slice(2)], { allowUnknownOptions: true })
  return {
    projects: [options.project ?? []].flat(),
    // `vitest list` runs nothing and `vitest related` names its files as an option: neither is a run without a filter.
    filters: [...(argv[2] === 'list' ? ['list'] : []), ...filter, ...[options.related ?? []].flat()],
    sharded: options.shard !== undefined,
    changed: options.changed !== undefined && options.changed !== false,
  }
}

interface GuardInput {
  readonly argv: ReadonlyArray<string>
  readonly ci: boolean
  /** This machine sends its checks to fleet workers, and nobody opted into a local run. */
  readonly fleet: boolean
}

/** Why this command line is refused, or `undefined` when it may run. */
const refusalOf = (input: GuardInput): string | undefined => {
  if (input.ci) return undefined
  const shape = shapeOf(input.argv)
  if (shape.filters.length > 0 || shape.sharded) return undefined
  if (shape.projects.length > 0 && !shape.projects.includes('system')) {
    if (!input.fleet || shape.changed || !shape.projects.includes('unit')) return undefined
    return [
      'A run of every unit test is refused on this machine: it sends checks to the fleet, and one here slows every agent thread it hosts.',
      'Run what the change needs on the fleet: `node --run test:remote -- unit --changed --typecheck`, or `node --run test:remote -- unit <files>`.',
      'If the command named a file, the flag before it took it as its value: write `--flag=value`.',
      'To run it here anyway, set NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1.',
    ].join(' ')
  }
  return [
    'A run of every system test is refused outside CI: it starts hundreds of servers and browsers and stalls every agent thread on this machine.',
    'Name the files: `node --run test:system -- plugins/<plugin>/test/<file>.system.test.ts` (`pnpm run test:system -- <files>` forwards the `--` to Vitest, which ignores the files after it),',
    'or run them on the fleet: `node --run test:remote -- system <files>`. Unit tests the change needs: `node --run test:select -- --run`.',
  ].join(' ')
}

/**
 * Asked only for a run a fleet would refuse. The orchestrator's address is computed, so Vite does not follow it: a module
 * the config imports, `import('./x.ts')` included, is an input of the unit project, and an edit to one runs all of it.
 */
const sendsToFleet = async (cwd: string): Promise<boolean> => {
  const address = new URL('../test-remote/orchestrator.ts', import.meta.url).href
  const [{ Effect }, NodeServices, { Orchestrator }] = await Promise.all([
    import('effect'),
    import('@effect/platform-node/NodeServices'),
    // SAFETY: `address` is that same file.
    import(address) as Promise<typeof import('../test-remote/orchestrator.ts')>,
  ])

  return Effect.runPromise(Orchestrator.typechecksOnFleet(cwd).pipe(Effect.provide(NodeServices.layer)))
}

/** Throws before Vitest starts a full system run outside CI, or a full unit run beside a fleet. */
const assertAllowed = async (input: { readonly argv: ReadonlyArray<string>; readonly ci: boolean; readonly cwd: string }): Promise<void> => {
  const refusal = refusalOf({ ...input, fleet: true })
  if (refusal === undefined) return
  if (refusalOf({ ...input, fleet: false }) === undefined && !(await sendsToFleet(input.cwd))) return
  throw new Error(refusal)
}

export class FullRunGuard {
  static readonly shapeOf = shapeOf
  static readonly refusalOf = refusalOf
  static readonly assertAllowed = assertAllowed
}
