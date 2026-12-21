import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import { Effect, Option, Stream } from 'effect'

/**
 * Whether a branch's work is already on the base, proven from the repository and never from a name: every commit of
 * `base..tip` has a patch-equivalent commit on the base (`git cherry`), or merging the tip into the base leaves the base's
 * tree unchanged (an empty interdiff: a rebased or squashed landing whose commits no longer match one by one). Anything
 * the proof cannot settle (a git that fails, a merge that conflicts) is `landed: false` with the reason: a doubt keeps the
 * branch.
 */
export interface LandedProof {
  readonly landed: boolean
  readonly how: 'patch-id' | 'interdiff' | null
  /** Commits of `base..tip` with no patch-equivalent on the base. */
  readonly unproven: number
  readonly total: number
  readonly reason: string
}

export type Spawner = Effect.Success<typeof ChildProcessSpawner.ChildProcessSpawner>

export const git = (input: { readonly spawner: Spawner; readonly repository: string; readonly args: ReadonlyArray<string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* input.spawner.spawn(
        ChildProcess.make('git', ['-C', input.repository, ...input.args], { stdin: 'ignore', stderr: 'ignore', forceKillAfter: '5 seconds' }),
      )
      const [code, text] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 'unbounded' })

      return { ok: Number(code) === 0, text: text.trim() }
    }),
  ).pipe(Effect.orElseSucceed(() => ({ ok: false, text: '' })))

const doubt = (reason: string): LandedProof => ({ landed: false, how: null, unproven: 0, total: 0, reason })

export const proveLanded = Effect.fn('leftovers landed proof')(function* (input: {
  readonly spawner: Spawner
  readonly repository: string
  readonly base: string
  readonly tip: string
}) {
  const run = (args: ReadonlyArray<string>) => git({ spawner: input.spawner, repository: input.repository, args })
  const resolved = yield* Effect.all([
    run(['rev-parse', '--verify', '--quiet', `${input.base}^{commit}`]),
    run(['rev-parse', '--verify', '--quiet', `${input.tip}^{commit}`]),
  ])
  if (!resolved[0].ok) return doubt(`${input.base} does not resolve to a commit in ${input.repository}`)
  if (!resolved[1].ok) return doubt(`${input.tip} does not resolve to a commit in ${input.repository}`)
  const cherry = yield* run(['cherry', input.base, input.tip])
  if (!cherry.ok) return doubt(`git cherry ${input.base} ${input.tip} failed in ${input.repository}`)
  const lines = cherry.text === '' ? [] : cherry.text.split('\n')
  const unproven = lines.filter(line => line.startsWith('+')).length
  const total = lines.length
  if (total === 0) return { landed: true, how: 'patch-id', unproven, total, reason: `it holds no commit beyond ${input.base}` } satisfies LandedProof
  if (unproven === 0)
    return { landed: true, how: 'patch-id', unproven, total, reason: `all ${total} commits are on ${input.base} by patch-id` } satisfies LandedProof
  const merged = yield* run(['merge-tree', '--write-tree', input.base, input.tip])
  const baseTree = yield* run(['rev-parse', `${input.base}^{tree}`])
  const mergedTree = Option.fromNullishOr(merged.text.split('\n')[0])
  if (merged.ok && baseTree.ok && Option.isSome(mergedTree) && mergedTree.value === baseTree.text)
    return { landed: true, how: 'interdiff', unproven, total, reason: `merging it into ${input.base} changes nothing (empty interdiff)` } satisfies LandedProof

  return {
    landed: false,
    how: null,
    unproven,
    total,
    reason: `${unproven} of ${total} commits have no patch-equivalent on ${input.base} and merging it would change ${input.base}`,
  } satisfies LandedProof
})
