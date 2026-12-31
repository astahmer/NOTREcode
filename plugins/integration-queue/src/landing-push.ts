import { Array, Clock, Duration, Effect, FileSystem, Option, Order, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { StackText } from './lane-candidates.ts'
import { connectionEnv } from './landing-git-connection.ts'
import type { PushTurnPort } from './landing-ledger-shared.ts'
import { PullRequestMarks, type PullRequestRefusal } from './pull-request-mark.ts'
import { readBranchCommits, readOwnAddresses } from './pull-request-check.ts'

/**
 * Publication (integration-queue-step2 S4): the queue host's half of a landing, decision for decision as `landq.sh`
 * (`push_lock_*`, `push_mutex_*`, `fetch_verified`, `push_verified`, `verify_landing`). A lander never pushes main: it
 * prints `LANDED <token> <sha>` and leaves the commit in its clone. This host checks the token against the lane's push
 * lock and its own consumer lock, fetches each verified commit and pushes fast-forward only, one batch at a time under the
 * push mutex. Nothing is ever forced; a main that moved re-gates instead of refusing.
 */

/** Why a verified commit was not pushed: the shell's PUSH_WHY words, which the ledger and the requeue read. */
type PushWhy =
  | 'line-held'
  | 'pull-request'
  | 'no-push-repo'
  | 'cannot-fetch-origin'
  | 'main-moved'
  | 'push-refused'
  | 'fetch-failed'
  | 'token-mismatch'
  | 'lock-taken'

interface VerifyResult {
  /** 0 every LANDED commit pushed, 1 some not (`why`), 2 nothing to push (the lander refused the batch). */
  readonly code: 0 | 1 | 2
  readonly pushed: ReadonlyArray<string>
  readonly why: Option.Option<PushWhy>
  /** git's own error for that failure, one line, when it said one (a fetch the lander's clone refused names why). */
  readonly detail: Option.Option<string>
  /** The pull request refusal that stopped the push, when that is why it failed. */
  readonly refusal: Option.Option<PullRequestRefusal>
  /** The lander's output with each pushed commit's READY verdicts turned PUSHED (the shell's `$out.pushed`). */
  readonly output: string
}

const git = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make('git', [...args], { stdin: 'ignore', env: yield* connectionEnv('git'), extendEnv: true }))
    const [text, error, code] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
      { concurrency: 'unbounded' },
    )

    return { ok: code === 0, text: text.trim(), error: oneLine(error) }
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => ({ ok: false, text: '', error: '' })),
  )

/** git's error text clipped to one line for a ledger note. */
const oneLine = (text: string) =>
  text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
    .join(' / ')
    .slice(0, 300)

/** The shell's text rules for a lander's output. */
export class LandedOutput {
  /** The LANDED commits, first appearance order, no repeats. */
  static shas(output: string) {
    return Array.dedupe(Array.flatMap(output.split('\n'), line => Array.fromNullishOr(/^LANDED \S+ (\S+)/u.exec(line)?.[1])))
  }

  /** The finished lines of an output read while it is written: its last line can be half a sha. */
  static whole(output: string) {
    return output.slice(0, output.lastIndexOf('\n') + 1)
  }

  /**
   * The LANDED commits a READY verdict names: a gate that dies between the two lines would otherwise leave a pushed
   * commit whose lines say nothing.
   */
  static ready(output: string) {
    const verdicts = output.split('\n').filter(line => line.startsWith('VERDICT ') && line.includes(' READY '))

    return LandedOutput.shas(output).filter(sha => verdicts.some(line => line.includes(` ${sha} gate`)))
  }

  /**
   * Whether this LANDED commit may carry one of these lines: its READY verdicts say which it has, and one that no verdict
   * names (a gate that died between the two lines) may have any of them.
   */
  static mayCarry(output: string, sha: string, branches: ReadonlyArray<string>) {
    if (Array.isReadonlyArrayEmpty(branches)) return false
    const verdicts = output.split('\n').filter(line => line.startsWith('VERDICT ') && line.includes(' READY ') && line.includes(` ${sha} gate`))

    return Array.isReadonlyArrayEmpty(verdicts) || verdicts.some(line => branches.some(branch => line.startsWith(`VERDICT agent-imp-${branch} `)))
  }

  /** Every LANDED token, joined as the shell joins them (`sort -u | tr -d ' \n'`). */
  static token(output: string) {
    const tokens = Array.dedupe(Array.flatMap(output.split('\n'), line => Array.fromNullishOr(/^LANDED (\S+)/u.exec(line)?.[1])))
    return Array.sort(tokens, Order.String).join('')
  }

  /** The READY verdicts naming one of these commits become PUSHED (`sed "/ (sha|sha) gate/s/ READY / PUSHED /"`). */
  static promote(output: string, pushed: ReadonlyArray<string>) {
    if (Array.isReadonlyArrayEmpty(pushed)) return output
    return output
      .split('\n')
      .map(line => (Array.some(pushed, sha => line.includes(` ${sha} gate`)) ? line.replace(' READY ', ' PUSHED ') : line))
      .join('\n')
  }
}

export const makeLandingPush = Effect.fnUntraced(function* (input: {
  readonly directory: string
  /** The bare repository this host pushes main from (`$REPO`), and the origin it is created with when missing. */
  readonly repo: string
  readonly origin: Option.Option<string>
  /** The branch of origin the queue lands on; `main` when the caller names none. */
  readonly base?: string | undefined
  readonly lane: number
  /** The consumer's pid: a push lock is ours only while the consumer lock still names it. */
  readonly consumerPid: string
  readonly alive: (pid: string) => Effect.Effect<boolean>
  /**
   * Whether this verified commit carries a line withdrawn with `hold`, read right before its push: such a commit is never
   * pushed, and its batch is gated again without the line (`heldIn`).
   */
  readonly held: (output: string, sha: string) => Effect.Effect<boolean>
  /**
   * The pull request and author rules for one verified commit, asked right before its push: a refusal means nothing is
   * pushed and the lane refuses the line that carries it. The callback fetches the base fresh and reads `origin/<base>..<sha>`.
   */
  readonly pullRequest: (sha: string) => Effect.Effect<Option.Option<PullRequestRefusal>>
  /** Own author addresses, beside the push repository's own, for matching a branch to its refusal. */
  readonly ownAuthors?: ReadonlyArray<string> | undefined
  /** Seconds between fetch attempts grow by this step (15 s: m1 drops ssh for seconds at a time). */
  readonly fetchBackoffSeconds?: number
  readonly pushWaitSeconds?: number
  /** The shared queue's one push turn, asked after this host's own mutex (S5); absent, this host is the only pusher. */
  readonly turn?: PushTurnPort | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const run = (args: ReadonlyArray<string>) => git(args).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
  const inRepo = (args: ReadonlyArray<string>) => run(['--git-dir', input.repo, ...args])
  const base = input.base ?? 'main'
  const lockFile = path.join(input.directory, `push.lane${String(input.lane)}.lock`)
  const mutex = path.join(input.directory, 'push.mutex')
  const seconds = Effect.map(Clock.currentTimeMillis, millis => Math.floor(millis / 1000))
  const tries = (input.pushWaitSeconds ?? 120) * 2
  /** Commits `publish` put on main while their gate still ran: `verify` needs no lander to say so again. */
  const published = new Set<string>()

  /** `push_lock_begin`: the lane's token, lander and lease, replaced atomically. */
  const begin = Effect.fn('landing push lock begin')(function* (seq: number, lander: string, branches: string, budgetSeconds: number) {
    const at = yield* seconds
    const token = `${String(at)}-${input.consumerPid}-${String(input.lane)}-${String(seq)}`
    yield* fs.writeFileString(`${lockFile}.tmp`, `${token}\t${lander}\t${branches}\t${String(at)}\t${String(at + budgetSeconds + 120)}\n`)
    yield* fs.rename(`${lockFile}.tmp`, lockFile)

    return token
  })

  /** The consumer lock still names this consumer: a consumer whose lease was taken over records and pushes nothing. */
  const owns = Effect.fn('landing consumer lease owns')(function* () {
    const owner = yield* fs.readFileString(path.join(input.directory, 'consumer.lock', 'owner')).pipe(Effect.option)

    return Option.isSome(owner) && owner.value.split(' ')[0] === input.consumerPid
  })

  /** `push_lock_ours`: the lane's lock still names this token and the consumer lock still names this consumer. */
  const ours = Effect.fn('landing push lock ours')(function* (token: string) {
    const lock = yield* fs.readFileString(lockFile).pipe(Effect.option)
    if (Option.isNone(lock) || lock.value.split('\t')[0] !== token) return false

    return yield* owns()
  })

  const end = Effect.fn('landing push lock end')(function* (token: string) {
    if (yield* ours(token)) yield* fs.remove(lockFile, { force: true })
  })

  /**
   * `push_mutex_begin`: one pusher at a time; a dead or 5-minute-old holder is taken over; none after the wait. The tries
   * left are the wait: `publish` passes the last one and gives up at once instead.
   */
  const acquireMutex: (seqs: string, attempt: number) => Effect.Effect<Option.Option<string>> = Effect.fnUntraced(function* (seqs, attempt) {
    const taken = yield* fs.makeDirectory(mutex).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    )
    if (taken) {
      yield* fs
        .writeFileString(path.join(mutex, 'pid'), `${input.consumerPid} ${String(yield* seconds)} lane ${String(input.lane)} ${seqs}\n`)
        .pipe(Effect.ignore)
      return Option.none()
    }
    const holder = Option.getOrElse(yield* fs.readFileString(path.join(mutex, 'pid')).pipe(Effect.option), () => '').trim()
    const pid = holder.split(' ')[0] ?? ''
    const info = yield* fs.stat(mutex).pipe(Effect.option)
    const modified = Option.flatMap(info, stat => stat.mtime)
    const now = yield* Clock.currentTimeMillis
    const old = Option.isSome(modified) && now - modified.value.getTime() > 300_000
    if ((pid !== '' && !(yield* input.alive(pid))) || old) {
      yield* fs.remove(mutex, { recursive: true }).pipe(Effect.ignore)
      return yield* acquireMutex(seqs, attempt)
    }
    if (attempt + 1 >= tries) return Option.some(`push mutex held by ${holder === '' ? 'a live pusher' : holder} past ${String(input.pushWaitSeconds ?? 120)}s`)
    yield* Effect.sleep('500 millis')

    return yield* acquireMutex(seqs, attempt + 1)
  })

  const releaseMutex = Effect.gen(function* () {
    const holder = yield* fs.readFileString(path.join(mutex, 'pid')).pipe(Effect.option)
    if (Option.isSome(holder) && holder.value.split(' ')[0] === input.consumerPid) yield* fs.remove(mutex, { recursive: true }).pipe(Effect.ignore)
  })

  /** This host's mutex, then the shared queue's turn within the same wait; the mutex is given back when the turn is refused. */
  const acquire = Effect.fn('landing push acquire')(function* (seqs = '', attempt = 0): Effect.fn.Return<Option.Option<string>> {
    const busy = yield* acquireMutex(seqs, attempt)
    if (Option.isSome(busy) || input.turn === undefined) return busy
    let answer = yield* input.turn.take
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one question per try, half a second apart
    for (let tried = attempt + 1; answer === 'waiting' && tried < tries; tried++) {
      yield* Effect.sleep('500 millis')
      answer = yield* input.turn.take
    }
    if (answer === 'granted') return Option.none()
    yield* releaseMutex

    return Option.some(
      answer === 'lost'
        ? 'the lease of this batch in the shared store ended before its push'
        : `the shared store gave no push turn within ${String(input.pushWaitSeconds ?? 120)}s: another machine pushes, or the store did not answer`,
    )
  })

  const release = Effect.fn('landing push release')(function* () {
    if (input.turn !== undefined) yield* input.turn.give
    yield* releaseMutex
  })

  /** `ensure_repo`: the bare repository, created with its origin on first use. */
  const ensureRepo = Effect.fnUntraced(function* () {
    if (yield* fs.exists(path.join(input.repo, 'HEAD')).pipe(Effect.orElseSucceed(() => false))) return true
    if (Option.isNone(input.origin)) return false
    yield* fs.makeDirectory(input.repo, { recursive: true }).pipe(Effect.ignore)
    if (!(yield* run(['init', '-q', '--bare', input.repo])).ok) return false

    return (yield* inRepo(['remote', 'add', 'origin', input.origin.value])).ok
  })

  /**
   * `fetch_verified_once`: the sha itself, else the `_lander` branch the gate just moved, if it names that sha. The
   * lander's clone serves the sha whatever its own config: a clone without `uploadpack.allowAnySHA1InWant` refused it as
   * an unadvertised object once `_lander` had moved to the next bisection gate (2026-12-22, #2925 on a lander).
   * Answers git's error when it fails, empty when fetched.
   */
  const fetchOnce = Effect.fnUntraced(function* (remote: string, sha: string) {
    if (!(yield* ensureRepo())) return Option.some('no push repository')
    const bySha = yield* inRepo(['fetch', '-q', '--no-tags', '--upload-pack=git -c uploadpack.allowAnySHA1InWant=true upload-pack', remote, sha])
    if (bySha.ok) return Option.none()
    const byBranch = yield* inRepo(['fetch', '-q', '--no-tags', remote, 'refs/heads/_lander:refs/landq/lander'])
    if (byBranch.ok && (yield* inRepo(['rev-parse', 'refs/landq/lander'])).text === sha) return Option.none()

    return Option.some(bySha.error === '' ? 'git fetch failed with no message' : bySha.error)
  })

  /** `fetch_verified`: four tries, 15, 30 and 45 s apart; git's last error when every try failed. */
  const fetchVerified = Effect.fn('landing push fetch')(function* (remote: string, sha: string) {
    const step = input.fetchBackoffSeconds ?? 15
    let error = Option.none<string>()
    for (let attempt = 1; attempt <= 4; attempt++) {
      error = yield* fetchOnce(remote, sha)
      if (Option.isNone(error)) return error
      if (attempt < 4) yield* Effect.sleep(Duration.seconds(attempt * step))
    }

    return error
  })

  /** A commit already on the base stays pushed whatever was held since: this repository pushed it, so it can say so itself. */
  const heldBack = Effect.fnUntraced(function* (output: string, sha: string) {
    if (published.has(sha) || !(yield* input.held(output, sha))) return false
    yield* inRepo(['fetch', '-q', '--no-tags', 'origin', base])

    return !(yield* inRepo(['merge-base', '--is-ancestor', sha, `origin/${base}`])).ok
  })

  /**
   * `push_verified`: a push without force is the proof that main is an ancestor of the commit (git refuses it otherwise,
   * and origin moves main only from the commit git compared with), so main is read only to say why a push failed. When
   * main is still an ancestor, the push most likely lost its connection: one more try, because a new gate costs minutes.
   *
   * A push that failed and a main that cannot be read say nothing about each other: the push may have moved main and lost
   * its answer with the same connection. So the push itself is asked again after a wait (`waits` times, 15 then 30 s
   * apart): git answers a commit main already holds with success and moves nothing. `cannot-fetch-origin` is left for an
   * origin that stayed unreachable throughout.
   */
  const pushVerified = Effect.fn('landing push publish')(function* (sha: string, waits = 2): Effect.fn.Return<Option.Option<PushWhy>> {
    if (!(yield* ensureRepo())) return Option.some('no-push-repo')
    const attempt = Effect.gen(function* (): Effect.fn.Return<Option.Option<PushWhy>> {
      if ((yield* inRepo(['push', '-q', 'origin', `${sha}:refs/heads/${base}`])).ok) return Option.none()
      if (!(yield* inRepo(['fetch', '-q', '--no-tags', 'origin', base])).ok) return Option.some('cannot-fetch-origin')
      // Already on main: this push moved it and lost the answer, or a consumer restarted between its push and its ledger row.
      if ((yield* inRepo(['merge-base', '--is-ancestor', sha, `origin/${base}`])).ok) return Option.none()

      return Option.some((yield* inRepo(['merge-base', '--is-ancestor', `origin/${base}`, sha])).ok ? 'push-refused' : 'main-moved')
    })
    let refused = false
    let waited = 0
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one push at a time: each asks again what the last one left unanswered
    while (true) {
      const why = yield* attempt
      if (Option.contains(why, 'push-refused') && !refused) refused = true
      else if (Option.contains(why, 'cannot-fetch-origin') && waited < waits) {
        waited += 1
        yield* Effect.sleep(Duration.seconds(waited * (input.fetchBackoffSeconds ?? 15)))
      } else return why
    }
  })

  /**
   * Hands the staged commit of one lander's gate to another lander, whose own gate then stands on it: through this host's
   * repository, to a private ref of that lander's clone. False when either did not answer: that gate stands on main.
   */
  const carry = Effect.fn('landing push carry')(function* (from: string, to: string, sha: string) {
    const carried = Effect.gen(function* () {
      if (Option.isSome(yield* fetchOnce(from, sha))) return false

      return (yield* inRepo(['push', '-q', '--receive-pack=git receive-pack', to, `+${sha}:refs/landq/stack`])).ok
    })

    return Option.getOrElse(yield* Effect.timeoutOption(carried, '60 seconds'), () => false)
  })

  /**
   * A gate that stood on the other lane's commit proved its own only for a main that is exactly that commit. The commit it
   * lands contains the other lane's, so a fast-forward would accept it on an older main too and push lines nobody
   * verified: main is read first, under the push mutex. Read from the gate's output, so a restarted consumer knows it.
   */
  const offItsBase = Effect.fnUntraced(function* (output: string, sha: string): Effect.fn.Return<Option.Option<PushWhy>> {
    const under = StackText.base(output)
    if (Option.isNone(under)) return Option.none()
    if (!(yield* ensureRepo())) return Option.some('no-push-repo')
    if (!(yield* inRepo(['fetch', '-q', '--no-tags', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`])).ok)
      return Option.some('cannot-fetch-origin')
    if ((yield* inRepo(['rev-parse', `refs/remotes/origin/${base}`])).text === under.value) return Option.none()

    return (yield* inRepo(['merge-base', '--is-ancestor', sha, `refs/remotes/origin/${base}`])).ok ? Option.none() : Option.some('main-moved')
  })

  /**
   * A verified commit pushed while its gate still runs: a split batch prints each green half's commit as soon as that half
   * is green, and the rest can take ten minutes more, in which the other lane pushes and the green half is gated again
   * (2026-12-22: 21 of 40 green commits waited over a minute for their push). The same proofs as `verify`, in the same
   * order: the token, the lease, fast-forward only. One try and no wait, because `verify` handles the
   * commit again once the gate ended, and records it there. True once main holds the commit.
   */
  const publish = Effect.fn('landing push publish early')(function* (output: string, sha: string, token: string, remote: string) {
    if (LandedOutput.token(output) !== token || Option.isSome(StackText.base(output))) return false
    if (Option.isSome(yield* fetchOnce(remote, sha))) return false

    return yield* Effect.acquireUseRelease(
      acquire('early', tries - 1),
      busy =>
        Effect.gen(function* () {
          if (Option.isSome(busy) || !(yield* ours(token)) || (yield* heldBack(output, sha))) return false
          if (Option.isSome(yield* input.pullRequest(sha))) return false
          if (Option.isSome(yield* pushVerified(sha, 0))) return false
          published.add(sha)

          return true
        }),
      busy => (Option.isSome(busy) ? Effect.void : release()),
    )
  })

  /** `verify_landing`: every LANDED line under this lane's token, each commit fetched and pushed in order. */
  const verify = Effect.fn('landing push verify')(function* (output: string, token: string, remote: string): Effect.fn.Return<VerifyResult> {
    const shas = LandedOutput.shas(output)
    if (Array.isReadonlyArrayEmpty(shas)) return { code: 2, pushed: [], why: Option.none(), detail: Option.none(), refusal: Option.none(), output }
    if (LandedOutput.token(output) !== token)
      return { code: 1, pushed: [], why: Option.some('token-mismatch'), detail: Option.none(), refusal: Option.none(), output }
    if (!(yield* ours(token))) return { code: 1, pushed: [], why: Option.some('lock-taken'), detail: Option.none(), refusal: Option.none(), output }
    const pushed: Array<string> = []
    // The first failure names the batch: a later half that pushed must not hide an earlier half it left unpushed.
    let failed: Option.Option<PushWhy> = Option.none()
    let detail: Option.Option<string> = Option.none()
    let refusal: Option.Option<PullRequestRefusal> = Option.none()
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- main moves one fast-forward at a time, in LANDED order
    for (const sha of shas) {
      const fetchError = published.has(sha) ? Option.none<string>() : yield* fetchVerified(remote, sha)
      const off = Option.isNone(fetchError) ? yield* offItsBase(output, sha) : Option.some<PushWhy>('fetch-failed')
      const held = Option.isNone(off) ? yield* heldBack(output, sha) : false
      const pulled = Option.isNone(off) && !held && !published.has(sha) ? yield* input.pullRequest(sha) : Option.none<PullRequestRefusal>()
      const decide = Effect.gen(function* () {
        if (Option.isSome(off)) return off
        if (held) return Option.some<PushWhy>('line-held')
        if (Option.isSome(pulled)) return Option.some<PushWhy>(pulled.value.fetchFailed === true ? 'cannot-fetch-origin' : 'pull-request')

        return yield* pushVerified(sha)
      })
      const why = yield* decide
      if (Option.isNone(why)) pushed.push(sha)
      else if (Option.isNone(failed)) {
        failed = why
        detail = Option.isSome(pulled) ? Option.some(pulled.value.message) : fetchError
        refusal = Option.isSome(pulled) && pulled.value.fetchFailed !== true ? pulled : Option.none()
      }
    }

    return { code: Option.isNone(failed) ? 0 : 1, pushed, why: failed, detail, refusal, output: LandedOutput.promote(output, pushed) }
  })

  /** The branches of a batch whose commits carry this refusal, read from the push repository after a fresh fetch of the base. */
  const pullRequestLine = Effect.fn('landing push pull request line')(function* (branches: ReadonlyArray<string>, refusal: PullRequestRefusal) {
    const matched: Array<string> = []
    if (!(yield* ensureRepo())) return matched
    const refspecs = [
      `+refs/heads/${base}:refs/remotes/origin/${base}`,
      ...branches.filter(branch => branch !== base).map(branch => `+refs/heads/${branch}:refs/remotes/origin/${branch}`),
    ]
    if (!(yield* inRepo(['fetch', '-q', '--no-tags', 'origin', ...refspecs])).ok) return matched
    const own = yield* readOwnAddresses({ spawner, gitDir: input.repo, repo: input.repo, configured: input.ownAuthors })
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each branch is read in batch order and the matches keep that order
    for (const branch of branches) {
      const commits = yield* readBranchCommits({ spawner, gitDir: input.repo, base, branch })
      if (Option.isNone(commits)) continue
      const reading = PullRequestMarks.read({ commits: commits.value, own })
      if (reading.refusals.length > 0 || reading.atMarks.some(mark => refusal.atNumbers.includes(mark.number))) matched.push(branch)
    }

    return matched
  })

  return { begin, owns, ours, end, acquire, release, carry, fetchVerified, pushVerified, publish, verify, pullRequestLine }
})
