import { ToCompletion } from '@notrecode/kernel/command-to-completion'
import { Effect, Option } from 'effect'
import type { OwnedRecord } from './contracts.ts'
import { git, proveLanded, type Spawner } from './landed.ts'

/**
 * The releaser of a declared `bookmark` (a local branch, the one a colocated JJ bookmark exports) and `remote-branch`
 * (`<remote>/<branch>`): the row's `path` is the repository and its `revision` the commit the ref pointed at. A ref is
 * deleted only while it still points at that revision and every commit of it is on the trunk (by patch-id, or because
 * merging it changes nothing), so a branch someone moved or that holds unlanded work is kept. The preview reads local
 * refs only; the release reads the remote fresh and deletes through a compare-and-swap on the revision.
 */

interface BranchTarget {
  readonly repository: string
  readonly revision: string
  readonly remote: string | null
  readonly name: string
}

type Verdict = { readonly blocker: string; readonly target: null } | { readonly blocker: null; readonly target: BranchTarget }

const targetOf = (record: OwnedRecord): Verdict => {
  if (record.path === null) return { blocker: `${record.id} names no repository: declare it again with path set to the checkout that holds it.`, target: null }
  if (record.revision === null)
    return { blocker: 'Not known if it is on main: its last commit was not recorded. Compare it with main, then delete it yourself.', target: null }
  if (record.kind === 'bookmark') return { blocker: null, target: { repository: record.path, revision: record.revision, remote: null, name: record.key } }
  const slash = record.key.indexOf('/')
  if (slash <= 0 || slash === record.key.length - 1) return { blocker: `${record.id} is not <remote>/<branch>: release it yourself.`, target: null }

  return {
    blocker: null,
    target: { repository: record.path, revision: record.revision, remote: record.key.slice(0, slash), name: record.key.slice(slash + 1) },
  }
}

const labelOf = (target: BranchTarget): string => (target.remote === null ? `bookmark ${target.name}` : `${target.name} on ${target.remote}`)

/** The trunk a ref must be on: the remote's own trunk for a pushed branch, `origin`'s for a bookmark. */
const baseOf = (input: { readonly target: BranchTarget; readonly trunk: string }): string => `refs/remotes/${input.target.remote ?? 'origin'}/${input.trunk}`

const localRefOf = (target: BranchTarget): string => (target.remote === null ? `refs/heads/${target.name}` : `refs/remotes/${target.remote}/${target.name}`)

const noGit = 'this installation cannot run git (no ChildProcessSpawner), so no landing can be proven.'

export const branchReleaser = (deps: { readonly spawner: Option.Option<Spawner>; readonly trunk: string }) => {
  const check = (record: OwnedRecord) =>
    Effect.gen(function* () {
      const verdict = targetOf(record)
      if (verdict.target === null) return { blocker: verdict.blocker, action: 'nothing' }
      if (Option.isNone(deps.spawner)) return { blocker: noGit, action: 'nothing' }
      const spawner = deps.spawner.value
      const target = verdict.target
      const tip = yield* git({ spawner, repository: target.repository, args: ['rev-parse', '--verify', '--quiet', localRefOf(target)] })
      const gone = !tip.ok || tip.text === ''
      if (gone && target.remote === null) return { blocker: null, action: `forget ${labelOf(target)}: it is already gone`, brief: 'already gone' }
      if (!gone && tip.text !== target.revision)
        return { blocker: `${labelOf(target)} moved since it was declared (now ${tip.text.slice(0, 12)}): release it yourself.`, action: 'nothing' }
      const base = baseOf({ target, trunk: deps.trunk })
      const proof = yield* proveLanded({ spawner, repository: target.repository, base, tip: target.revision })
      if (!proof.landed) return { blocker: `${labelOf(target)} is kept: ${proof.reason}.`, action: 'nothing' }

      return {
        blocker: null,
        action: `delete ${labelOf(target)}: ${proof.reason}`,
        brief: `commit ${target.revision.slice(0, 7)} ${proof.total === 0 ? `stays on ${deps.trunk}` : `(${proof.reason.replaceAll(base, deps.trunk)})`}`,
      }
    })

  const release = (record: OwnedRecord) =>
    Effect.gen(function* () {
      const verdict = targetOf(record)
      if (verdict.target === null) return { released: false, message: verdict.blocker }
      if (Option.isNone(deps.spawner)) return { released: false, message: noGit }
      const spawner = deps.spawner.value
      const target = verdict.target
      const run = (args: ReadonlyArray<string>) => git({ spawner, repository: target.repository, args })
      /** These rewrite refs, so a caller that goes away does not cut them. */
      const write = (args: ReadonlyArray<string>) => ToCompletion.run(run(args))
      const head = `refs/heads/${target.name}`
      const base = baseOf({ target, trunk: deps.trunk })
      if (target.remote === null) {
        const local = yield* run(['rev-parse', '--verify', '--quiet', head])
        if (!local.ok || local.text === '') return { released: true, message: `Bookmark ${target.name} is already gone.` }
        if (local.text !== target.revision) return { released: false, message: `Bookmark ${target.name} moved since it was declared; nothing was deleted.` }
        const proof = yield* proveLanded({ spawner, repository: target.repository, base, tip: target.revision })
        if (!proof.landed) return { released: false, message: `Bookmark ${target.name} is kept: ${proof.reason}.` }
        const deleted = yield* write(['update-ref', '-d', head, target.revision])
        if (!deleted.ok) return { released: false, message: `Bookmark ${target.name} moved while it was proven; nothing was deleted.` }

        return { released: true, message: `Deleted bookmark ${target.name}: ${proof.reason}.` }
      }
      const remote = target.remote
      const listed = yield* run(['ls-remote', '--heads', remote, head])
      if (!listed.ok) return { released: false, message: `${remote} did not answer for ${target.name}; nothing was deleted. Retry once it is reachable.` }
      const remoteSha = listed.text.split(/\s/u)[0] ?? ''
      if (remoteSha === '') return { released: true, message: `${target.name} is already gone from ${remote}.` }
      if (remoteSha !== target.revision) return { released: false, message: `${target.name} moved on ${remote} since it was declared; nothing was deleted.` }
      const fetched = yield* write(['fetch', '--quiet', '--no-tags', remote, `+refs/heads/${deps.trunk}:${base}`])
      if (!fetched.ok) return { released: false, message: `Fetching ${deps.trunk} from ${remote} failed; nothing was deleted.` }
      const proof = yield* proveLanded({ spawner, repository: target.repository, base, tip: target.revision })
      if (!proof.landed) return { released: false, message: `${target.name} is kept: ${proof.reason}.` }
      const pushed = yield* write(['push', '--quiet', `--force-with-lease=${head}:${target.revision}`, remote, `:${head}`])
      if (!pushed.ok) return { released: false, message: `${remote} refused to delete ${target.name}; it may have moved. Nothing else changed.` }
      yield* write(['update-ref', '-d', localRefOf(target), target.revision])

      return { released: true, message: `Deleted ${target.name} on ${remote}: ${proof.reason}.` }
    })

  return { check, release }
}

/**
 * Each remote a `remote-branch` record lives on whose branch count, as this machine last fetched it, is past the budget.
 * Local tracking refs only: a list never touches the network, so the count is as fresh as the last fetch.
 */
export const remotesOverBudget = Effect.fn('leftovers branch budget')(function* (input: {
  readonly spawner: Option.Option<Spawner>
  readonly records: ReadonlyArray<OwnedRecord>
  readonly budget: number
}) {
  if (Option.isNone(input.spawner)) return []
  const spawner = input.spawner.value
  const remotes = new Map<string, { readonly gitDir: string; readonly remote: string }>()
  for (const record of input.records) {
    if (record.kind !== 'remote-branch') continue
    const verdict = targetOf(record)
    if (verdict.target === null || verdict.target.remote === null) continue
    const gitDir = verdict.target.repository
    const remote = verdict.target.remote
    remotes.set(`${gitDir}\u0000${remote}`, { gitDir, remote })
  }
  const counted = yield* Effect.forEach(
    [...remotes.values()],
    entry =>
      Effect.map(git({ spawner, repository: entry.gitDir, args: ['for-each-ref', '--format=%(refname)', `refs/remotes/${entry.remote}/`] }), listed => ({
        gitDir: entry.gitDir,
        remote: entry.remote,
        branches: listed.ok ? listed.text.split('\n').filter(name => name !== '' && name !== `refs/remotes/${entry.remote}/HEAD`).length : 0,
        budget: input.budget,
      })),
    { concurrency: 4 },
  )

  return counted.filter(entry => entry.branches > entry.budget)
})
