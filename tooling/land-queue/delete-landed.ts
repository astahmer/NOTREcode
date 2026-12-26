import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { landedAmong } from '@notrecode/integration-queue/landed-elsewhere'
import { LedgerFormat } from '@notrecode/integration-queue/landing-ledger'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Clock, Config, Console, Duration, Effect, FileSystem, Option, Path, Stdio } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { type LocalName, LocalNameRules } from './local-names.ts'
import { ReplacedRules, type JudgedBranch } from './replaced.ts'

/**
 * `node tooling/land-queue/delete-landed.ts <remote> <line>...` — after the lander pushed these lines straight to main,
 * delete each line's branch on `<remote>` and its companions (`autofix-<line>`, `agent-imp-<line>`,
 * `relay-autofix-<line>`), like GitHub's "delete branch on merge" (owner, 2026-12-07). Run from a git checkout that
 * has `<remote>`. A branch the remote no longer has is skipped, `main` and the branch the queue lands on (`DELETE_LANDED_BASE`,
 * `main` when unset) are never deleted, and a failure here never
 * changes a verdict: it prints `DELETED <names>` or `DELETE_FAILED …`. The lane records `pushed` while this runs, so
 * whoever waited may push the same name again: each deletion holds only for the commit just listed, and a branch that
 * moved since stays (`KEPT <names>`). With `DELETE_LANDED_JJ_REPO` naming a jj
 * checkout, the same names' local bookmarks there are forgotten too once the remote side is clean (`FORGOT <names>`
 * or `FORGET_FAILED …`): a landed line's bookmarks otherwise stay in that repo for good.
 *
 * Then it sweeps: a line is often a merge of many pushed pieces, and only the merged line's name reaches this hook, so
 * the pieces stayed (530 branches on 2026-12-23, 438 of them landed). Every other branch whose work that base holds
 * (`landedAmong`, the rule the queue page uses) is deleted too, leased on the commit that was judged, after its tip is
 * kept as `refs/landed/<branch>` in this clone: a title can match a piece amended after it landed. It leaves `main`, the base,
 * `keep/…`, pull request heads and the lines `DELETE_LANDED_KEEP` names, and stops after `DELETE_LANDED_SWEEP_SECONDS`
 * (30; 0 turns it off), starting elsewhere next time.
 *
 * Last come the replaced versions of a line that has not landed (`replaced.ts`): every change main lacks is also on a
 * newer branch. `DELETE_LANDED_REPLACED` says what happens to them: `preview` (the default) names each one with the branch
 * that replaced it (`WOULD_SWEEP …`), `delete` keeps its tip as `refs/heads/keep/<branch>` in this clone and deletes it,
 * at most `DELETE_LANDED_REPLACED_LIMIT` (25) a run, `off` does not look. Only a proven one goes: each commit is on the
 * newer branch as it is, or jj's evolution log in `DELETE_LANDED_JJ_REPO` shows it as an earlier version of one there. It
 * leaves the same branches as the sweep, those `DELETE_LANDED_UNTOUCHED` names (which both leave), a refused line
 * waiting for its fix (`DELETE_LANDED_REFUSED`; `-` for none; unset, empty or `?` is not known, and then none goes), another author's work, a branch a workspace stands on, and one whose tip
 * this hook has not seen in place for `DELETE_LANDED_SETTLED_SECONDS` (3600). What only looks replaced is printed as
 * `LISTED <branch>@<sha>: looks replaced by <newer>; stays: <why>`. Whatever could not be read counts against deleting.
 * A refused line whose proven replacement is itself open in the queue waits for nothing any more, and goes too.
 *
 * With them go the lines withdrawn from the queue (`DELETE_LANDED_WITHDRAWN`, words `<branch>:<seconds>`), under the same
 * switch, limit and exceptions: nothing lands them, so nothing else would ever delete their branch. A line is often
 * queued again under its name minutes later, so it goes `DELETE_LANDED_WITHDRAWN_SECONDS` (900) after the withdrawal, and
 * not when it was committed to since, nor while it is the last branch with the work of one deleted earlier.
 *
 * `delete-landed.ts <remote>` without a line, after a gate that pushed nothing, does only this last part.
 *
 * With `DELETE_LANDED_JJ_REPO`, the last look is at the local names there that no remote has any more (`local-names.ts`).
 * `DELETE_LANDED_LOCAL` is `preview` (the default: the log says how many could go), `delete` or `off`. A name goes only when each
 * commit the base lacks has a namesake there with the same patch, all of it is this clone's own author's, its tip is a day
 * old and has not moved for a day (`DELETE_LANDED_LOCAL_SETTLED_SECONDS`), and nothing uses it: no workspace, open plan row or
 * open line, and nothing in the name that could be a thread's id. Name and commit are written to `delete-landed-forgotten.tsv`
 * in this clone first, and the commit stays: jj holds it by a ref of its own, and a name whose commit has none stays. A run
 * that would remove more than `DELETE_LANDED_LOCAL_LIMIT` (100) removes none.
 *
 * The lane starts this beside its next batch, and a run waits for the one before it, so the queue moves on before a
 * deletion. `DELETE_LANDED_TIPS` holds origin's branches as `git ls-remote` printed them before that wait (`?`: they could
 * not be read): a landed branch that is elsewhere by now was pushed again and stays. `DELETE_LANDED_LEDGER` is the queue's
 * ledger file, read again right before each deletion: a line that is open in it stays, whatever was handed over at the
 * start, and nothing goes while it cannot be read.
 *
 * `delete-landed.ts --preview <remote>` only says what all of them would delete now, name by name, and deletes and keeps nothing.
 *
 * Past `DELETE_LANDED_BRANCH_BUDGET` branches (20) it prints
 * `OVER_BUDGET <remote> holds <n> branches, over <budget>: <names>`.
 */

interface Captured {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
}

const lastLine = (text: string): string => text.trimEnd().split('\n').at(-1) ?? ''

const run = Effect.fn('delete-landed command')(function* (input: {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly writes?: boolean
  readonly maxBytes?: number
}) {
  const captured = yield* captureProcess({
    command: input.command,
    args: input.args,
    cwd: input.cwd,
    timeout: Duration.seconds(60),
    maxBytes: input.maxBytes ?? 1024 * 1024,
    writes: input.writes,
  }).pipe(Effect.option)
  if (Option.isNone(captured)) return { ok: false, stdout: '', stderr: '' } satisfies Captured

  // Cut output lost its beginning: a list read from it would miss branches or changes.
  return { ok: captured.value.exitCode === 0 && !captured.value.truncated, stdout: captured.value.stdout, stderr: captured.value.stderr } satisfies Captured
})

/** Each branch `ls-remote` listed, with the commit it is at. */
const remoteBranches = (text: string): ReadonlyMap<string, string> =>
  new Map(
    text.split('\n').flatMap(line => {
      const [, sha, branch] = /^([0-9a-f]+)[ \t]+refs\/heads\/(.+)$/u.exec(line) ?? []
      return sha === undefined || branch === undefined ? [] : [[branch, sha] as const]
    }),
  )

/** The branches a `git push --porcelain` of deletions reports deleted. */
const deletedBranches = (text: string): ReadonlySet<string> =>
  new Set(
    text.split('\n').flatMap(line => {
      const [mark, ref = ''] = line.split('\t')
      return mark === '-' && ref.startsWith(':refs/heads/') ? [ref.slice(':refs/heads/'.length)] : []
    }),
  )

/** Runs these `git update-ref --stdin` lines as one transaction. */
const updateRefs = Effect.fn('delete-landed update refs')(function* (input: { readonly gitDir: string; readonly cwd: string }, lines: ReadonlyArray<string>) {
  if (lines.length === 0) return
  yield* run({
    command: 'sh',
    args: ['-c', 'git=$1; shift; printf "%s\\n" "$@" | git "$git" update-ref --stdin', 'sh', `--git-dir=${input.gitDir}`, ...lines],
    cwd: input.cwd,
    writes: true,
  })
})

/**
 * Deletes these refs in one transaction, so git rewrites `packed-refs` once. A push that deletes branches, and jj when it
 * exports forgotten bookmarks, both rewrite the whole file for every ref: 4 s each in a repository with 167,000 of them,
 * under the lock every jj command waits for (2026-12-23). Each ref goes only while it still holds the value just read;
 * when one moved, nothing is deleted here and the push or jj does it the slow way. Answers the lines it ran.
 */
const dropRefs = Effect.fn('delete-landed drop refs')(function* (input: {
  readonly gitDir: string
  readonly refs: ReadonlyArray<string>
  readonly cwd: string
}) {
  const git = `--git-dir=${input.gitDir}`
  const listed = yield* run({ command: 'git', args: [git, 'for-each-ref', '--format=delete %(refname) %(objectname)', ...input.refs], cwd: input.cwd })
  const wanted = new Set(input.refs)
  // A pattern also matches everything below it (`refs/heads/a` lists `refs/heads/a/b`): only the exact names go.
  const deletions = listed.stdout.split('\n').filter(line => wanted.has(line.split(' ')[1] ?? ''))
  yield* updateRefs(input, deletions)

  return deletions
})

/**
 * The names open in the queue at this moment, by its ledger file; none known when that cannot be read. Without a ledger, as
 * in a run by hand, nothing is open beyond what `DELETE_LANDED_KEEP` names.
 */
const openNow = Effect.gen(function* () {
  const file = yield* Config.String('DELETE_LANDED_LEDGER').pipe(Config.withDefault(''))
  if (file === '') return Option.some<ReadonlySet<string>>(new Set())
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(file).pipe(Effect.option)
  if (Option.isNone(text)) {
    yield* Console.log(`DELETE_FAILED the queue's ledger ${file} could not be read, so nothing is deleted`)
    return Option.none<ReadonlySet<string>>()
  }

  return Option.some<ReadonlySet<string>>(
    new Set(
      LedgerFormat.latest(LedgerFormat.rows(text.value)).flatMap(row =>
        row.state === 'queued' || row.state === 'held' || row.state === 'running' ? [row.branch] : [],
      ),
    ),
  )
})

/** Branches judged in one git run: small enough that the sweep's deadline is checked often. */
const sweepChunk = 5

interface Tip {
  readonly name: string
  readonly sha: string
}

/** Deletes these branches on the remote in one push, each leased on its judged commit; answers the names that went. */
const deleteTips = Effect.fn('delete-landed delete tips')(function* (input: {
  readonly remote: string
  readonly cwd: string
  readonly gitDir: string
  readonly tips: ReadonlyArray<Tip>
}) {
  const { remote, cwd, gitDir } = input
  if (input.tips.length === 0) return new Set<string>()
  const open = yield* openNow
  if (Option.isNone(open)) return new Set<string>()
  const queued = input.tips.filter(({ name }) => open.value.has(name))
  if (queued.length > 0) yield* Console.log(`SWEEP_KEPT ${queued.map(({ name }) => name).join(' ')}: queued since the listing`)
  const tips = input.tips.filter(({ name }) => !open.value.has(name))
  if (tips.length === 0) return new Set<string>()
  // Like the named branches: before the push, which deletes the tracking refs it finds one by one.
  const dropped = yield* dropRefs({ gitDir, cwd, refs: tips.map(({ name }) => `refs/remotes/${remote}/${name}`) })
  const pushed = yield* run({
    command: 'git',
    args: [
      'push',
      '--porcelain',
      ...tips.map(({ name, sha }) => `--force-with-lease=refs/heads/${name}:${sha}`),
      remote,
      ...tips.map(({ name }) => `:refs/heads/${name}`),
    ],
    cwd,
    writes: true,
  })
  // One moved branch fails the push's exit code while the others are deleted, so each ref's own line decides.
  const gone = deletedBranches(pushed.stdout)
  const refused = tips.filter(({ name }) => !gone.has(name))
  const back = new Set(refused.map(({ name }) => `refs/remotes/${remote}/${name}`))
  yield* updateRefs(
    { gitDir, cwd },
    dropped.filter(line => back.has(line.split(' ')[1] ?? '')).map(line => line.replace(/^delete /u, 'create ')),
  )
  if (refused.length > 0) yield* Console.log(`SWEEP_KEPT ${refused.map(({ name }) => name).join(' ')}: ${lastLine(pushed.stderr)}`)

  return gone
})

const words = (text: string): ReadonlyArray<string> => text.split(/\s+/u).filter(word => word !== '')

const short = ({ name, sha }: Tip) => `${name}@${sha.slice(0, 12)}`

/** The branch tips a workspace of the jj repository stands on; none when they could not be read. */
const basesIn = Effect.fn('delete-landed workspace bases')(function* (input: {
  readonly jjRepo: string
  readonly remote: string
  readonly base: string
  readonly cwd: string
  readonly tips: ReadonlySet<string>
}) {
  if (input.jjRepo === '') return Option.none<ReadonlySet<string>>()
  const graph = yield* run({
    command: 'jj',
    args: [
      '--no-pager',
      '--color=never',
      '-R',
      input.jjRepo,
      '--ignore-working-copy',
      'log',
      '--no-graph',
      '-r',
      `"${input.base}"@${input.remote}..working_copies()`,
      '-T',
      ReplacedRules.graphTemplate,
    ],
    cwd: input.cwd,
  })

  return graph.ok ? Option.some(ReplacedRules.workspaceBases(ReplacedRules.parseGraph(graph.stdout), input.tips)) : Option.none<ReadonlySet<string>>()
})

/** The earlier versions jj's evolution log has of each of these commits; one it could not tell has none. */
const historyIn = Effect.fn('delete-landed evolution')(function* (input: {
  readonly jjRepo: string
  readonly cwd: string
  readonly shas: ReadonlyArray<string>
}) {
  const logs = yield* Effect.forEach(
    input.shas,
    sha =>
      run({
        command: 'jj',
        args: [
          '--no-pager',
          '--color=never',
          '-R',
          input.jjRepo,
          '--ignore-working-copy',
          'evolog',
          '--no-graph',
          '-r',
          sha,
          '-T',
          'commit.commit_id() ++ "\\n"',
        ],
        cwd: input.cwd,
      }).pipe(Effect.map(log => [sha, new Set(log.ok ? words(log.stdout) : [])] as const)),
    { concurrency: 4 },
  )

  return new Map<string, ReadonlySet<string>>(logs)
})

/** Names the replaced versions among `candidates`, and with `remove` deletes the proven ones; answers the names that went. */
const sweepReplaced = Effect.fn('delete-landed replaced')(function* (input: {
  readonly remote: string
  readonly base: string
  readonly cwd: string
  readonly gitDir: string
  readonly remove: boolean
  readonly record: boolean
  readonly branches: ReadonlyArray<Tip>
  readonly candidates: ReadonlyArray<Tip>
  /** The lines open in the queue. */
  readonly queued: ReadonlySet<string>
}) {
  const { remote, base, cwd, gitDir, branches, candidates, queued } = input
  const none: ReadonlySet<string> = new Set<string>()
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const git = (args: ReadonlyArray<string>, writes = false) => run({ command: 'git', args, cwd, writes })
  const limit = yield* Config.Int('DELETE_LANDED_REPLACED_LIMIT').pipe(Config.withDefault(25))
  const settled = yield* Config.Int('DELETE_LANDED_SETTLED_SECONDS').pipe(Config.withDefault(3600))
  const jjRepo = yield* Config.String('DELETE_LANDED_JJ_REPO').pipe(Config.withDefault(''))
  const refused = yield* Config.String('DELETE_LANDED_REFUSED').pipe(Config.withDefault('?'))
  const withdrawn = ReplacedRules.parseWithdrawn(yield* Config.String('DELETE_LANDED_WITHDRAWN').pipe(Config.withDefault('')))
  const grace = yield* Config.Int('DELETE_LANDED_WITHDRAWN_SECONDS').pipe(Config.withDefault(900))

  // A push leaves no time on the branch, only on the commit: when a tip moved is what this hook saw itself.
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)
  const seenFile = path.join(gitDir, 'delete-landed-seen')
  const seen = ReplacedRules.tipsSeen({ before: yield* fs.readFileString(seenFile).pipe(Effect.orElseSucceed(() => '')), tips: branches, now })
  if (input.record) yield* fs.writeFileString(seenFile, seen.text).pipe(Effect.ignore)

  // Judged on the listed commits, not on refs a push may move meanwhile.
  const read = yield* run({
    command: 'bash',
    args: ['-c', ReplacedRules.changesScript, 'bash', `refs/remotes/${remote}/${base}`, ...branches.map(({ name, sha }) => `${name}=${sha}`)],
    cwd,
  })
  const judged = read.ok ? ReplacedRules.parseChanges(read.stdout) : []
  const main = judged.find(({ name }) => name === 'main')
  if (main === undefined) {
    yield* Console.log('DELETE_FAILED sweep: the changes of the branches could not be read')
    return none
  }
  const rest: ReadonlyArray<JudgedBranch> = judged.filter(({ name }) => name !== 'main')
  const looks = ReplacedRules.replacedAmong({ main: main.changes, branches: rest })
  const bases = yield* basesIn({ jjRepo, remote, base, cwd, tips: new Set(branches.map(({ sha }) => sha)) })
  const waiting = new Set(words(refused))
  const foreign = new Set(rest.filter(({ changes }) => !changes.every(({ mine }) => mine)).map(({ name }) => name))
  const stays = ({ name, sha }: Tip): string | undefined => {
    if (waiting.has('?')) return 'the refused lines are not known'
    if (foreign.has(name)) return 'it holds work of another author'
    if (Option.isNone(bases)) return 'the workspaces could not be read'
    if (bases.value.has(sha)) return 'a workspace stands on it'
    if (now - (seen.since.get(name) ?? now) < settled) return 'its tip moved, or was first seen, too recently'

    return undefined
  }
  const fix = 'a refused line waits for its fix'
  const changes = new Map(rest.map(branch => [branch.name, branch.changes]))
  /** Why a withdrawn line stays; undefined when it goes. */
  const withdrawnStays = (tip: Tip, at: number): string | undefined => {
    const own = changes.get(tip.name)
    if (own === undefined) return 'its commits could not be read'
    if (now - at < grace) return 'it may be queued again'
    if (own.some(change => change.at > at)) return 'it was committed to after that'

    return waiting.has(tip.name) ? fix : stays(tip)
  }
  const ended = new Map<string, string | undefined>(
    candidates.flatMap(tip => {
      const at = withdrawn.get(tip.name)

      return at === undefined ? [] : [[tip.name, withdrawnStays(tip, at)] as const]
    }),
  )
  const leaving = new Set([...ended].flatMap(([name, why]) => (why === undefined ? [name] : [])))
  if (leaving.size > 0) {
    // What went earlier because one of these holds its work must not lose its last branch with it.
    const listing = yield* git(['for-each-ref', '--format=%(refname:lstrip=3) %(objectname)', 'refs/heads/keep/'])
    const kept = listing.stdout.split('\n').flatMap(line => {
      const [ref = '', sha = ''] = line.split(' ')
      const name = ref.endsWith(`-${sha.slice(0, 12)}`) ? ref.slice(0, -13) : ref

      return sha === '' || withdrawn.has(name) ? [] : [{ name, sha }]
    })
    const ids = new Set([...leaving].flatMap(name => (changes.get(name) ?? []).flatMap(({ id }) => (id === '' ? [] : [id]))))
    const shas = kept.length === 0 ? [] : [...new Set(rest.flatMap(branch => branch.changes.filter(({ id }) => ids.has(id)).map(({ sha }) => sha)))]
    const last = ReplacedRules.lastWith({ branches: rest, going: leaving, kept, history: yield* historyIn({ jjRepo, cwd, shas }) })
    for (const name of leaving) {
      const held = last.get(name)
      if (!listing.ok) ended.set(name, 'the branches deleted earlier could not be read')
      else if (held !== undefined) ended.set(name, `no other branch holds the work of ${held}, deleted earlier`)
    }
  }
  const over = new Set([...ended].flatMap(([name, why]) => (why === undefined ? [name] : [])))
  // A withdrawn line that goes now is no branch that stays, so it replaces nothing.
  const holders = rest.filter(({ name }) => !over.has(name))
  const may = new Set(candidates.filter(tip => !over.has(tip.name) && stays(tip) === undefined).map(({ name }) => name))
  const history = yield* historyIn({ jjRepo, cwd, shas: ReplacedRules.historyWanted({ branches: holders, may }) })
  const shown = ReplacedRules.provenReplaced({ branches: holders, may, history })
  // A refused line's fix has come when the branch that replaced it is in the queue.
  const proven = new Map([...shown].filter(([name, newer]) => !waiting.has(name) || queued.has(newer)))
  const reason = (name: string) => (over.has(name) ? 'withdrawn from the queue' : `replaced by ${proven.get(name) ?? ''}`)
  const going = candidates.filter(({ name }) => over.has(name) || proven.has(name))
  for (const tip of candidates) {
    if (over.has(tip.name) || proven.has(tip.name)) continue
    // Amended within one second, both versions have the same commit time: only the evolution log tells them apart.
    const newer = looks.get(tip.name) ?? shown.get(tip.name)
    const why = ended.get(tip.name)
    if (why !== undefined) yield* Console.log(`LISTED ${short(tip)}: withdrawn from the queue; stays: ${why}`)
    else if (newer !== undefined)
      yield* Console.log(
        `LISTED ${short(tip)}: looks replaced by ${newer}; stays: ${stays(tip) ?? (waiting.has(tip.name) ? fix : 'not every commit is proven to be on a branch that stays')}`,
      )
  }
  if (!input.remove) {
    for (const tip of going) yield* Console.log(`WOULD_SWEEP ${short(tip)}: ${reason(tip.name)}`)
    return none
  }
  if (going.length === 0) return none
  if (going.length > limit) yield* Console.log(`REPLACED_LEFT ${String(going.length - limit)}: at most ${String(limit)} go in one run`)

  // Both the branch and the one that replaces it are read again: a push since the listing leaves the branch alone.
  const again = yield* git(['ls-remote', remote, 'refs/heads/*', 'refs/pull/*/head'])
  const tips = new Map(again.ok ? again.stdout.split('\n').map(line => [line.split('\t')[1] ?? '', line.split('\t')[0] ?? ''] as const) : [])
  const pullHeads = new Set([...tips].flatMap(([ref, sha]) => (ref.startsWith('refs/pull/') ? [sha] : [])))
  const listed = new Map(branches.map(({ name, sha }) => [name, sha]))
  const still = (name: string) => tips.has(`refs/heads/${name}`) && tips.get(`refs/heads/${name}`) === listed.get(name)
  const kept = yield* Effect.filter(
    going.slice(0, limit).map(tip => ({ ...tip, keep: `refs/heads/keep/${tip.name}` })),
    tip =>
      Effect.gen(function* () {
        if (!still(tip.name) || pullHeads.has(tip.sha)) return false
        if (!over.has(tip.name) && !still(proven.get(tip.name) ?? '')) return false
        const at = yield* git(['rev-parse', '-q', '--verify', tip.keep])
        // Another version may be kept under this name already: both stay.
        if (at.ok && at.stdout.trim() !== tip.sha) tip.keep = `${tip.keep}-${tip.sha.slice(0, 12)}`

        return (yield* git(['update-ref', tip.keep, tip.sha], true)).ok
      }),
  )
  const gone = yield* deleteTips({ remote, cwd, gitDir, tips: kept })
  for (const tip of kept) {
    if (!gone.has(tip.name)) continue
    yield* Console.log(`SWEPT ${short(tip)}: ${reason(tip.name)}; back: git --git-dir=${gitDir} push ${remote} ${tip.keep}:refs/heads/${tip.name}`)
  }

  return gone
})

const sweep = Effect.fn('delete-landed sweep')(function* (input: {
  readonly remote: string
  readonly base: string
  readonly cwd: string
  readonly preview: boolean
  /** Branches pushed again while the landed ones were deleted: a title could still match what landed. */
  readonly pushedAgain: ReadonlySet<string>
  /** Whether main moved: without a push there is no newly landed piece to look for. */
  readonly pushed: boolean
}) {
  const { remote, base, cwd, preview, pushedAgain, pushed } = input
  const git = (args: ReadonlyArray<string>) => run({ command: 'git', args, cwd })
  const gitWrites = (args: ReadonlyArray<string>) => run({ command: 'git', args, cwd, writes: true })
  const seconds = yield* Config.Int('DELETE_LANDED_SWEEP_SECONDS').pipe(Config.withDefault(30))
  const budget = yield* Config.Int('DELETE_LANDED_BRANCH_BUDGET').pipe(Config.withDefault(20))
  const replacedMode = yield* Config.Literals(['preview', 'delete', 'off'], 'DELETE_LANDED_REPLACED').pipe(Config.withDefault('preview' as const))
  const queued = new Set(words(yield* Config.String('DELETE_LANDED_KEEP').pipe(Config.withDefault(''))))
  const open = new Set([...queued, ...words(yield* Config.String('DELETE_LANDED_UNTOUCHED').pipe(Config.withDefault('')))])
  const listed = yield* git(['ls-remote', remote, 'refs/heads/*', 'refs/pull/*/head'])
  if (!listed.ok) {
    yield* Console.log(`DELETE_FAILED ls-remote ${remote}`)
    return
  }
  const refs = listed.stdout.split('\n').flatMap(line => {
    const [sha, ref] = line.split('\t')
    return sha === undefined || ref === undefined ? [] : [{ sha, ref }]
  })
  const pullHeads = new Set(refs.filter(({ ref }) => ref.startsWith('refs/pull/')).map(({ sha }) => sha))
  const branches = refs.flatMap(({ sha, ref }) => (ref.startsWith('refs/heads/') ? [{ sha, name: ref.slice('refs/heads/'.length) }] : []))
  const left = new Map(branches.map(({ name, sha }) => [name, sha]))
  const candidates = branches.filter(
    ({ name, sha }) => name !== 'main' && name !== base && !name.startsWith('keep/') && !open.has(name) && !pushedAgain.has(name) && !pullHeads.has(sha),
  )

  if (seconds > 0 && candidates.length > 0) {
    const started = yield* Clock.currentTimeMillis
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const absolute = yield* git(['rev-parse', '--absolute-git-dir'])
    const gitDir = absolute.stdout.trim()
    const fetched = yield* gitWrites(['fetch', '-q', '--no-tags', remote, `+refs/heads/*:refs/remotes/${remote}/*`])
    if (!absolute.ok || !fetched.ok) {
      yield* Console.log(`DELETE_FAILED sweep: ${lastLine(fetched.stderr)}`)
      return
    }
    // A sweep cut by its deadline would judge the same first branches every time, so each run starts at another one.
    const first = Math.floor(started / 1000) % candidates.length
    const turned = [...candidates.slice(first), ...candidates.slice(0, first)]
    const landed: Array<Tip> = []
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each chunk starts only while the deadline allows
    for (let index = 0; pushed && index < turned.length; index += sweepChunk) {
      if ((yield* Clock.currentTimeMillis) - started > seconds * 1000) break
      const chunk = turned.slice(index, index + sweepChunk)
      const held = yield* landedAmong({ spawner, gitDir, base, bookmarks: chunk.map(({ name }) => name) }).pipe(
        Effect.orElseSucceed((): ReadonlySet<string> => new Set<string>()),
      )
      const kept = yield* Effect.filter(
        chunk.filter(({ name }) => held.has(name)),
        ({ name, sha }) =>
          Effect.gen(function* () {
            // The fetch may have read a newer push than the listing: only the commit that was judged may go.
            const judged = yield* git(['rev-parse', `refs/remotes/${remote}/${name}`])

            return judged.stdout.trim() === sha && (preview || (yield* gitWrites(['update-ref', `refs/landed/${name}`, sha])).ok)
          }),
      )
      landed.push(...kept)
    }
    if (preview) for (const tip of landed) yield* Console.log(`WOULD_SWEEP ${short(tip)}: its work is on ${base}`)
    const swept = preview ? new Set(landed.map(({ name }) => name)) : yield* deleteTips({ remote, cwd, gitDir, tips: landed })
    for (const name of swept) left.delete(name)
    if (!preview && swept.size > 0) {
      yield* Console.log(
        `SWEPT ${landed
          .filter(({ name }) => swept.has(name))
          .map(short)
          .join(' ')}`,
      )
    }

    if (replacedMode !== 'off') {
      // Every branch may replace, only a candidate may go.
      const gone = yield* sweepReplaced({
        remote,
        base,
        cwd,
        gitDir,
        remove: !preview && replacedMode === 'delete',
        record: !preview,
        branches: branches.filter(({ name }) => name !== 'main' && name !== base && left.has(name)),
        candidates: candidates.filter(({ name }) => left.has(name)),
        queued,
      })
      for (const name of gone) left.delete(name)
    }
  }
  if (left.size > budget)
    yield* Console.log(`OVER_BUDGET ${remote} holds ${String(left.size)} branches, over ${String(budget)}: ${[...left.keys()].slice(0, 40).join(' ')}`)
})

/** The history of a large repository: 13,000 titles are 1.3 MB. An answer over it fails, and then nothing goes. */
const historyBytes = 32 * 1024 * 1024

/** Names the local bookmarks whose work landed and that nothing uses, and with `delete` forgets them. */
const forgetLandedNames = Effect.fn('delete-landed local names')(function* (input: {
  readonly remote: string
  readonly base: string
  readonly cwd: string
  readonly preview: boolean
}) {
  const { remote, base, cwd, preview } = input
  const jjRepo = yield* Config.String('DELETE_LANDED_JJ_REPO').pipe(Config.withDefault(''))
  const mode = yield* Config.Literals(['preview', 'delete', 'off'], 'DELETE_LANDED_LOCAL').pipe(Config.withDefault('preview' as const))
  if (jjRepo === '' || mode === 'off') return
  const settled = yield* Config.Int('DELETE_LANDED_LOCAL_SETTLED_SECONDS').pipe(Config.withDefault(86_400))
  const limit = yield* Config.Int('DELETE_LANDED_LOCAL_LIMIT').pipe(Config.withDefault(100))
  const open = new Set([
    ...words(yield* Config.String('DELETE_LANDED_KEEP').pipe(Config.withDefault(''))),
    ...words(yield* Config.String('DELETE_LANDED_UNTOUCHED').pipe(Config.withDefault(''))),
  ])
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const jj = (args: ReadonlyArray<string>, writes = false) =>
    run({ command: 'jj', args: ['--no-pager', '--color=never', '-R', jjRepo, '--ignore-working-copy', ...args], cwd, writes, maxBytes: historyBytes })
  const stop = (why: string) => Console.log(`LOCAL_STAY no local name was looked at: ${why}`)

  const root = yield* jj(['git', 'root'])
  const clone = yield* run({ command: 'git', args: ['rev-parse', '--absolute-git-dir'], cwd })
  const me = yield* jj(['config', 'get', 'user.email'])
  if (!root.ok || !clone.ok || !me.ok || me.stdout.trim() === '') return yield* stop(`the repository or its author could not be read in ${jjRepo}`)
  const gitDir = root.stdout.trim()
  const git = (args: ReadonlyArray<string>) => run({ command: 'git', args: [`--git-dir=${gitDir}`, ...args], cwd, maxBytes: historyBytes })
  const script = (text: string, args: ReadonlyArray<string>) =>
    run({ command: 'bash', args: ['-c', `export GIT_DIR=$1; shift; ${text}`, 'bash', gitDir, ...args], cwd, maxBytes: historyBytes })
  const list = Effect.map(jj(['bookmark', 'list', '--all-remotes', '-T', LocalNameRules.namesTemplate]), listed =>
    listed.ok ? Option.some(LocalNameRules.parseNames(listed.stdout)) : Option.none<ReadonlyArray<LocalName>>(),
  )
  const main = `refs/remotes/${remote}/${base}`
  const listed = yield* list
  // The `--`: in a bare clone the base's ref is a file below `cwd` too, and git refuses a word that may be either.
  const titled = yield* git(['log', '--format=%H%x09%s', main, '--'])
  if (Option.isNone(listed) || !titled.ok) return yield* stop('the names or the base could not be read')
  const names = listed.value.filter(({ name }) => name !== 'main' && name !== base && !name.startsWith('keep/') && !open.has(name))
  if (names.length === 0) return
  // Otherwise the next jj command there drops the commits a forgotten name pointed at from every list.
  const abandons = yield* jj(['config', 'get', 'git.abandon-unreachable-commits'])
  if (abandons.stdout.trim() !== 'false')
    return yield* stop(`jj there hides the commits of a forgotten name. Run: jj -R ${jjRepo} config set --repo git.abandon-unreachable-commits false`)

  // A name says nothing about when it moved, only its commit does: later moves are what this hook saw itself.
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)
  const seenFile = path.join(clone.stdout.trim(), 'delete-landed-seen-local')
  const before = yield* fs.readFileString(seenFile).pipe(Effect.orElseSucceed(() => ''))
  const seen = ReplacedRules.tipsSeen({ before, tips: names, now: before === '' ? 0 : now })
  if (!preview) yield* fs.writeFileString(seenFile, seen.text).pipe(Effect.ignore)

  const tips = [...new Set(names.map(({ sha }) => sha))]
  const above = yield* git(['log', `--format=${LocalNameRules.commitFormat}`, ...tips, `^${main}`, '--'])
  const dated = yield* git(['log', '--no-walk=unsorted', '--format=%H %ct', ...tips, '--'])
  if (!above.ok || !dated.ok) return yield* stop('the commits of the names could not be read')
  const outside = LocalNameRules.outsideOf(names, LocalNameRules.parseCommits(above.stdout))
  const titles = LocalNameRules.parseTitles(titled.stdout)
  const titledThere = names.filter(({ name }) => LocalNameRules.titled(outside.get(name) ?? [], titles))
  if (titledThere.length === 0) return
  // `git grep` answers 1 for no match, which is an answer.
  const planned = yield* script('git grep -hE "^[[:space:]]*- \\[ \\]" "$1" -- plans; [ $? -le 1 ]', [main])
  const candidates = new Set(titledThere.map(({ sha }) => sha))
  const bases = yield* basesIn({ jjRepo, remote, base, cwd, tips: candidates })
  const held = yield* script('printf "refs/jj/keep/%s\\n" "$@" | git cat-file --batch-check="%(objectname)"', [...candidates])
  if (!planned.ok || Option.isNone(bases) || !held.ok)
    return yield* stop('the open plan rows, the workspaces, or the refs that hold the commits, could not be read')
  const heldTips = new Set(held.stdout.split('\n'))
  const written = new Map(dated.stdout.split('\n').map(line => [line.split(' ')[0] ?? '', Number(line.split(' ')[1])]))
  const author = me.stdout.trim()
  const reasons = new Map<string, number>()
  const without = (tips: ReadonlyArray<LocalName>, stays: (tip: LocalName) => string | undefined) =>
    tips.filter(tip => {
      const why = stays(tip)
      if (why !== undefined) reasons.set(why, (reasons.get(why) ?? 0) + 1)

      return why === undefined
    })
  const free = without(titledThere, ({ name, sha }) => {
    if (!(outside.get(name) ?? []).every(commit => commit.author === author)) return "another author's work"
    if (bases.value.has(sha)) return 'a workspace on it'
    if (LocalNameRules.namedIn(name, planned.stdout)) return 'an open plan row names it'
    if (LocalNameRules.namesThread(name)) return "a thread's id in the name"
    if (now - Math.max(written.get(sha) ?? now, seen.since.get(name) ?? now) < settled) return 'written or moved too recently'
    if (!heldTips.has(sha)) return 'no ref of jj holds the commit'

    return undefined
  })
  const other = `the same title on ${base}, other content`
  const read = (text: string, tips: ReadonlyArray<LocalName>) => {
    const wanted = LocalNameRules.wanted(new Map(tips.map(({ name }) => [name, outside.get(name) ?? []])), titles)

    return wanted.length === 0 ? Effect.succeed({ ok: true, stdout: '' }) : script(text, wanted)
  }
  // The files first, the patches only where those agree: the patches of all of them were 1.4 GB, after every landing.
  const listedFiles = yield* read(LocalNameRules.filesScript, free)
  if (!listedFiles.ok) return yield* stop('the changed files could not be read')
  const files = LocalNameRules.parseFiles(listedFiles.stdout)
  const near = without(free, ({ name }) => (LocalNameRules.sameFiles({ commits: outside.get(name) ?? [], titles, files }) ? undefined : other))
  const patched = yield* read(LocalNameRules.patchesScript, near)
  if (!patched.ok) return yield* stop('the patches could not be read')
  const patches = LocalNameRules.parsePatches(patched.stdout)
  const going = without(near, ({ name }) => (LocalNameRules.landed({ commits: outside.get(name) ?? [], titles, patches }) ? undefined : other))
  if (reasons.size > 0) yield* Console.log(`LOCAL_KEPT ${[...reasons].map(([why, count]) => `${String(count)}: ${why}`).join('; ')}`)
  if (going.length === 0) return
  if (preview) {
    for (const tip of going) yield* Console.log(`WOULD_FORGET ${tip.name}@${tip.sha}: its work is on ${base}`)
    return
  }
  if (mode === 'preview') {
    yield* Console.log(`WOULD_FORGET ${String(going.length)} local names; the list: delete-landed.ts --preview ${remote}`)
    return
  }

  if (going.length > limit)
    return yield* Console.log(
      `LOCAL_STAY no local name was removed: ${String(going.length)} could go, over ${String(limit)} at once. Read the list: delete-landed.ts --preview ${remote}; to allow it once, run it by hand with DELETE_LANDED_LOCAL_LIMIT=${String(going.length)}`,
    )

  // Read again right before: a name that moved, or that a workspace came to stand on, stays.
  const again = yield* list
  const basesNow = yield* basesIn({ jjRepo, remote, base, cwd, tips: candidates })
  if (Option.isNone(again) || Option.isNone(basesNow)) return yield* stop('the names could not be read a second time')
  const at = new Map(again.value.map(({ name, sha }) => [name, sha]))
  const openAgain = yield* openNow
  if (Option.isNone(openAgain)) return
  const last = going.filter(({ name, sha }) => at.get(name) === sha && !basesNow.value.has(sha) && !openAgain.value.has(name))
  if (last.length === 0) return
  const log = path.join(clone.stdout.trim(), 'delete-landed-forgotten.tsv')
  const noted = yield* fs.writeFileString(log, last.map(({ name, sha }) => `${String(now)}\t${name}\t${sha}\n`).join(''), { flag: 'a' }).pipe(Effect.isSuccess)
  if (!noted) return yield* stop(`${log} could not be written, and it is the way back`)
  const forgotten = yield* jj(['bookmark', 'forget', ...last.map(({ name }) => `exact:"${name}"`)], true)
  if (!forgotten.ok) return yield* Console.log(`FORGET_FAILED ${last.map(({ name }) => name).join(' ')}: ${lastLine(forgotten.stderr)}`)
  // After jj, never before: a jj command in between would take a missing ref for a deletion somebody made. Each only at its commit.
  yield* updateRefs(
    { gitDir, cwd },
    last.map(({ name, sha }) => `delete refs/heads/${name} ${sha}`),
  )
  yield* Console.log(
    `FORGOT ${String(last.length)} local names: ${last.map(short).join(' ')}; back: jj -R ${jjRepo} bookmark create <name> -r <commit>, both in ${log}`,
  )
})

const usage = 'delete-landed: usage: delete-landed.ts <remote> [<line>...] | --preview <remote>'

/** Deletes the landed lines' own branches and answers those pushed again since, which stay. */
const deleteNamed = Effect.fn('delete-landed named')(function* (input: {
  readonly remote: string
  readonly base: string
  readonly lines: ReadonlyArray<string>
  readonly cwd: string
}) {
  const { remote, base, lines, cwd } = input
  const kept = new Set<string>()
  const listed = yield* run({ command: 'git', args: ['ls-remote', '--heads', remote], cwd })
  if (!listed.ok) {
    yield* Console.log(`DELETE_FAILED ls-remote ${remote}`)
    return kept
  }
  const have = remoteBranches(listed.stdout)
  const early = yield* Config.String('DELETE_LANDED_TIPS').pipe(Config.withDefault(''))
  const open = yield* openNow
  const named = lines.map(line => ({
    line,
    own: [line, `autofix-${line}`, `agent-imp-${line}`, `relay-autofix-${line}`].filter(branch => branch !== 'main' && branch !== base),
  }))
  // Without both, what landed is not told from what was pushed since.
  if (early === '?' || Option.isNone(open)) {
    if (early === '?') yield* Console.log(`DELETE_FAILED ls-remote ${remote}, when the lines had just landed`)
    return new Set(named.flatMap(({ own }) => own))
  }
  const landedAt = early === '' ? have : remoteBranches(early)
  const queued = named.flatMap(({ line, own }) => (open.value.has(line) ? own : []))
  const names: Array<string> = []
  const gone: Array<{ readonly branch: string; readonly sha: string }> = []
  for (const branch of named.flatMap(({ own }) => own)) {
    const sha = have.get(branch)
    if (queued.includes(branch) || (sha !== undefined && landedAt.get(branch) !== sha)) kept.add(branch)
    else names.push(branch)
    if (sha !== undefined && !kept.has(branch)) gone.push({ branch, sha })
  }
  const sayKept = Effect.suspend(() => {
    const again = [...kept].filter(branch => have.has(branch))

    return again.length === 0 ? Effect.void : Console.log(`KEPT ${again.join(' ')}: pushed or queued again since the landing`)
  })
  const tracking = names.map(name => `refs/remotes/${remote}/${name}`)
  const checkout = yield* run({ command: 'git', args: ['rev-parse', '--absolute-git-dir'], cwd })
  const here = { gitDir: checkout.stdout.trim(), cwd }
  // Before the push, which deletes the tracking refs it finds one by one, also when it is given an address.
  const dropped = checkout.ok ? yield* dropRefs({ ...here, refs: tracking }) : []
  if (gone.length > 0) {
    const leases = gone.map(({ branch, sha }) => `--force-with-lease=refs/heads/${branch}:${sha}`)
    const refs = gone.map(({ branch }) => `:refs/heads/${branch}`)
    const pushed = yield* run({ command: 'git', args: ['push', '--porcelain', ...leases, remote, ...refs], cwd, writes: true })
    const deleted = deletedBranches(pushed.stdout)
    if (!pushed.ok) {
      // git words a moved branch by the moment it moved, before the push or during it: where the branch is now decides.
      const now = remoteBranches((yield* run({ command: 'git', args: ['ls-remote', '--heads', remote], cwd })).stdout)
      for (const { branch, sha } of gone) if (!deleted.has(branch) && (now.get(branch) ?? sha) !== sha) kept.add(branch)
      // These branches are still there, so the refs that track them come back.
      const back = new Set(gone.flatMap(({ branch }) => (deleted.has(branch) ? [] : [`refs/remotes/${remote}/${branch}`])))
      yield* updateRefs(
        here,
        dropped.filter(line => back.has(line.split(' ')[1] ?? '')).map(line => line.replace(/^delete /u, 'create ')),
      )
    }
    const removed = gone.filter(({ branch }) => deleted.has(branch))
    if (removed.length > 0) yield* Console.log(`DELETED ${removed.map(({ branch }) => branch).join(' ')}`)
    const failed = gone.filter(({ branch }) => !deleted.has(branch) && !kept.has(branch))
    if (!pushed.ok && failed.length > 0) {
      yield* sayKept
      yield* Console.log(`DELETE_FAILED ${failed.map(({ branch }) => branch).join(' ')}: ${lastLine(pushed.stderr)}`)
      return kept
    }
  }
  yield* sayKept

  const jjRepo = yield* Config.String('DELETE_LANDED_JJ_REPO').pipe(Config.withDefault(''))
  if (jjRepo === '') return kept
  const listedLocal = yield* run({
    command: 'jj',
    args: ['--no-pager', '--color=never', '-R', jjRepo, '--ignore-working-copy', 'bookmark', 'list', '-T', 'if(!remote, name ++ "\\n")'],
    cwd,
  })
  if (!listedLocal.ok) {
    yield* Console.log(`FORGET_FAILED bookmark list in ${jjRepo}: ${lastLine(listedLocal.stderr)}`)
    return kept
  }
  const localNames = new Set(listedLocal.stdout.split('\n').filter(name => name !== ''))
  const local = names.filter(name => localNames.has(name) && !kept.has(name))
  // Before jj forgets them: its export then finds the refs gone and has nothing left to delete one by one.
  const jjGitDir = yield* run({ command: 'jj', args: ['--no-pager', '--color=never', '-R', jjRepo, '--ignore-working-copy', 'git', 'root'], cwd })
  if (jjGitDir.ok)
    yield* dropRefs({
      gitDir: jjGitDir.stdout.trim(),
      refs: [...tracking.filter(ref => !kept.has(ref.slice(`refs/remotes/${remote}/`.length))), ...local.map(name => `refs/heads/${name}`)],
      cwd,
    })
  if (local.length === 0) return kept
  const forgotten = yield* run({
    command: 'jj',
    args: [
      '--no-pager',
      '--color=never',
      '-R',
      jjRepo,
      '--ignore-working-copy',
      'bookmark',
      'forget',
      '--include-remotes',
      ...local.map(name => `exact:${name}`),
    ],
    cwd,
    writes: true,
  })
  if (forgotten.ok) {
    yield* Console.log(`FORGOT ${local.join(' ')}`)
    return kept
  }
  yield* Console.log(`FORGET_FAILED ${local.join(' ')}: ${lastLine(forgotten.stderr)}`)

  return kept
})

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const cwd = path.resolve('.')
  const args = yield* (yield* Stdio.Stdio).args
  const base = yield* Config.String('DELETE_LANDED_BASE').pipe(Config.withDefault('main'))
  if (args[0] === '--preview' && args[1] !== undefined) {
    yield* sweep({ remote: args[1], base, cwd, preview: true, pushedAgain: new Set(), pushed: true })
    return yield* forgetLandedNames({ remote: args[1], base, cwd, preview: true })
  }
  const [remote, ...lines] = args
  if (remote === undefined || remote === '') {
    process.exitCode = 2
    yield* Console.error(usage)
    return
  }
  const pushed = lines.length > 0
  const pushedAgain = pushed ? yield* deleteNamed({ remote, base, lines, cwd }) : new Set<string>()
  yield* sweep({ remote, base, cwd, preview: false, pushedAgain, pushed })
  if (pushed) yield* forgetLandedNames({ remote, base, cwd, preview: false })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
