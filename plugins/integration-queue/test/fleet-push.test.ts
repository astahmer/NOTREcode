import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { IdleTime } from '@notrecode/kernel-test/idle-time'
import { Clock, Effect, FileSystem, Layer, Option, Path, type Scope } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { PushTurnPort } from '../src/landing-ledger-shared.ts'
import { LandedOutput, makeLandingPush } from '../src/landing-push.ts'
import { readyFolder } from '@notrecode/kernel-test/ready-folder'
import { gitRunner, makeRepositories } from './ready-repositories.ts'

/** The lander's verified commit on `_lander`, on top of the commit it has checked out. */
const verify = Effect.fn('verified commit')(function* (lander: string, file: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const run = yield* gitRunner
  yield* run(lander, ['checkout', '-qB', '_lander'])
  yield* fs.writeFileString(path.join(lander, file), `${file}\n`)
  yield* run(lander, ['add', '-A'])
  yield* run(lander, ['commit', '-qm', file])

  return yield* run(lander, ['rev-parse', 'HEAD'])
})

/** The two repositories, the lander's first verified commit, and `made.git`, the consumer's own repository once it has one. */
const copyRepositories = readyFolder(root =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const run = yield* gitRunner
    const { origin, lander } = yield* makeRepositories(root)
    yield* fs.writeFileString(path.join(root, 'verified'), yield* verify(lander, 'first.txt'))
    yield* run(root, ['init', '-q', '--bare', '--template=', 'made.git'])
    yield* run(root, ['--git-dir', 'made.git', 'remote', 'add', 'origin', origin])
  }),
)

/**
 * Publication (integration-queue-step2 S4) against a scratch origin and a scratch lander clone: a verified commit is
 * pushed fast-forward only under this lane's token and this consumer's lock, a foreign token or a taken lock pushes
 * nothing, a moved main re-gates, and one pusher holds the mutex at a time.
 */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-push-' })
  const run = yield* gitRunner
  yield* copyRepositories(root)
  const origin = path.join(root, 'origin.git')
  const lander = path.join(root, 'lander')
  const queue = path.join(root, 'q')
  yield* fs.makeDirectory(queue, { recursive: true })
  const originMain = run(origin, ['rev-parse', 'main'])
  const own = (pid: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.join(queue, 'consumer.lock'), { recursive: true })
      yield* fs.writeFileString(path.join(queue, 'consumer.lock', 'owner'), `${pid} host 0 run\n`)
    })
  /** The branches on hold now: a test puts one there while its commit waits for the push. */
  const holds = new Set<string>()
  const push = (pid: string, alive: (pid: string) => boolean = () => true, lane = 1, turn?: PushTurnPort, base?: string) =>
    makeLandingPush({
      directory: queue,
      repo: path.join(queue, 'git'),
      origin: Option.some(origin),
      base,
      lane,
      consumerPid: pid,
      alive: holder => Effect.succeed(alive(holder)),
      held: (output, sha) => Effect.sync(() => LandedOutput.mayCarry(output, sha, [...holds])),
      turn,
    })

  return {
    run,
    root,
    queue,
    lander,
    origin,
    /** The commit the lander verified first; `verified` makes the next one on top. */
    sha: yield* fs.readFileString(path.join(root, 'verified')),
    verified: (file: string) => verify(lander, file),
    /** The consumer's repository as an earlier landing left it; without this, the first push makes it. */
    earlierRepo: fs.rename(path.join(root, 'made.git'), path.join(queue, 'git')),
    originMain,
    own,
    push,
    holds,
  }
})

/** Git's work counts as work; a wait for the push mutex or between two tries takes no time. */
const live = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(IdleTime.layer.pipe(Layer.provideMerge(NodeServices.layer))))

describe('fleet push', () => {
  it('reads the LANDED commits and token and promotes only the pushed READY verdicts', () => {
    const output =
      'LANDED t1 aaa\nLANDED t1 bbb\nLANDED t1 aaa\nVERDICT agent-imp-x READY (git batch of 1) aaa gate 1m\nVERDICT agent-imp-y READY (git batch of 1) bbb gate 1m'
    assert.deepStrictEqual(LandedOutput.shas(output), ['aaa', 'bbb'])
    assert.strictEqual(LandedOutput.token(output), 't1')
    assert.include(LandedOutput.promote(output, ['aaa']), 'agent-imp-x PUSHED (git')
    assert.include(LandedOutput.promote(output, ['aaa']), 'agent-imp-y READY (git')
  })

  it.live('pushes a verified commit fast-forward under its own token and lock', () =>
    live(
      Effect.gen(function* () {
        const { sha, originMain, own, push, lander } = yield* fixture
        yield* own('100')
        const pusher = yield* push('100')
        const token = yield* pusher.begin(7, 'host-a', 'l-x', 900)
        assert.isTrue(yield* pusher.ours(token))
        const result = yield* pusher.verify(`LANDED ${token} ${sha}\nVERDICT agent-imp-l-x READY (git batch of 1) ${sha} gate 2m`, token, lander)
        assert.strictEqual(result.code, 0)
        assert.deepStrictEqual(result.pushed, [sha])
        assert.include(result.output, 'agent-imp-l-x PUSHED')
        assert.strictEqual(yield* originMain, sha)
        yield* pusher.end(token)
        assert.isFalse(yield* pusher.ours(token))
      }),
    ),
  )

  it.live('pushes no commit that carries a held line, early or at the end, and pushes the others', () =>
    live(
      Effect.gen(function* () {
        const { sha, originMain, own, push, lander, holds } = yield* fixture
        yield* own('100')
        const pusher = yield* push('100')
        const token = yield* pusher.begin(7, 'host-a', 'l-x l-y', 900)
        const before = yield* originMain
        const landed = `LANDED ${token} ${sha}`
        const output = `${landed}\nVERDICT agent-imp-l-x READY (git batch of 2) ${sha} gate 2m\nVERDICT agent-imp-l-y READY (git batch of 2) ${sha} gate 2m`
        holds.add('l-y')
        assert.isFalse(yield* pusher.publish(output, sha, token, lander))
        const held = yield* pusher.verify(output, token, lander)
        assert.deepStrictEqual([held.code, held.pushed, Option.getOrUndefined(held.why)], [1, [], 'line-held'])
        assert.include(held.output, 'agent-imp-l-x READY')
        // No verdict says which lines the commit has: it may have the held one.
        assert.strictEqual((yield* pusher.verify(landed, token, lander)).code, 1)
        assert.strictEqual(yield* originMain, before)
        holds.clear()
        holds.add('l-other')
        assert.strictEqual((yield* pusher.verify(output, token, lander)).code, 0)
        // Held after its push: main has it, and the ledger must say so.
        holds.add('l-y')
        const late = yield* push('100')
        assert.strictEqual((yield* late.verify(output, token, lander)).code, 0)
        assert.strictEqual(yield* originMain, sha)
      }),
    ),
  )

  it.live('a queue on another branch moves that branch and leaves main where it was', () =>
    live(
      Effect.gen(function* () {
        const { run, origin, sha, originMain, own, push, lander } = yield* fixture
        const before = yield* originMain
        yield* run(origin, ['branch', 'trunk', 'main'])
        yield* own('100')
        const pusher = yield* push('100', () => true, 1, undefined, 'trunk')
        const token = yield* pusher.begin(7, 'host-a', 'l-x', 900)
        const result = yield* pusher.verify(`LANDED ${token} ${sha}\nVERDICT agent-imp-l-x READY (git batch of 1) ${sha} gate 1m`, token, lander)
        assert.deepStrictEqual(result.pushed, [sha])
        assert.strictEqual(yield* run(origin, ['rev-parse', 'trunk']), sha)
        assert.strictEqual(yield* originMain, before, 'planted fault: a fixed refs/heads/main in the push')
      }),
    ),
  )

  it.live('pushes nothing for a foreign token, a taken lock or a batch the lander refused', () =>
    live(
      Effect.gen(function* () {
        const { sha, originMain, own, push, lander } = yield* fixture
        yield* own('100')
        const pusher = yield* push('100')
        const token = yield* pusher.begin(7, 'host-a', 'l-x', 900)
        const before = yield* originMain
        const foreign = yield* pusher.verify(`LANDED other ${sha}`, token, lander)
        assert.deepStrictEqual([foreign.code, foreign.why], [1, Option.some('token-mismatch')])
        yield* own('200')
        const taken = yield* pusher.verify(`LANDED ${token} ${sha}`, token, lander)
        assert.deepStrictEqual([taken.code, taken.why], [1, Option.some('lock-taken')])
        const refused = yield* pusher.verify('VERDICT agent-imp-l-x NOT_PUSHED gate=lint', token, lander)
        assert.strictEqual(refused.code, 2)
        assert.strictEqual(yield* originMain, before)
      }),
    ),
  )

  it.live('re-gates a moved main instead of forcing, and names a commit it cannot fetch', () =>
    live(
      Effect.gen(function* () {
        const { run, sha, verified, originMain, own, push, lander } = yield* fixture
        yield* own('100')
        const pusher = yield* push('100')
        const token = yield* pusher.begin(7, 'host-a', 'l-x', 900)
        // Another lane pushed first: origin's main is no longer an ancestor of the verified commit.
        yield* run(lander, ['checkout', '-qB', 'other', 'main'])
        yield* run(lander, ['commit', '-q', '--allow-empty', '-m', 'other lane'])
        yield* run(lander, ['push', '-q', 'origin', 'other:main'])
        const moved = yield* originMain
        const result = yield* pusher.verify(`LANDED ${token} ${sha}`, token, lander)
        assert.deepStrictEqual([result.code, result.why, result.pushed], [1, Option.some('main-moved'), []])
        assert.strictEqual(yield* originMain, moved)
        // A bisected batch: the first commit fails, the second pushes, the third is behind main; the batch names the first failure.
        const next = yield* verified('e.txt')
        const half = yield* pusher.verify(`LANDED ${token} ${'f'.repeat(40)}\nLANDED ${token} ${next}\nLANDED ${token} ${sha}`, token, lander)
        assert.deepStrictEqual([half.code, half.why, half.pushed], [1, Option.some('fetch-failed'), [next]])
      }),
    ),
  )

  it.live("fetches a verified commit the lander's clone no longer advertises, and names git's error when the fetch fails", () =>
    live(
      Effect.gen(function* () {
        const { run, root, queue, lander, sha, earlierRepo, originMain, own, push } = yield* fixture
        // The consumer's repo speaks protocol 0, as an ssh fetch can: there a clone without allowAnySHA1InWant refuses any
        // sha no ref names (2026-12-22: #2925 READY on cachyos, then `_lander` moved to the next bisection gate).
        yield* earlierRepo
        yield* run(root, ['--git-dir', `${queue}/git`, 'config', 'protocol.version', '0'])
        yield* run(lander, ['config', 'uploadpack.allowAnySHA1InWant', 'false'])
        yield* own('100')
        const pusher = yield* push('100')
        const token = yield* pusher.begin(8, 'host-a', 'l-x', 900)
        yield* run(lander, ['checkout', '-qB', '_lander', 'main'])
        yield* run(lander, ['commit', '-q', '--allow-empty', '-m', 'next bisection gate'])
        const result = yield* pusher.verify(`LANDED ${token} ${sha}`, token, lander)
        assert.deepStrictEqual([result.code, result.why, result.pushed], [0, Option.none(), [sha]])
        assert.strictEqual(yield* originMain, sha)
        const from = yield* Clock.currentTimeMillis
        const missing = yield* pusher.verify(`LANDED ${token} ${'f'.repeat(40)}`, token, lander)
        assert.deepStrictEqual([missing.code, missing.why], [1, Option.some('fetch-failed')])
        assert.strictEqual((yield* Clock.currentTimeMillis) - from, 90_000, 'four tries, 15, 30 and 45 seconds apart')
        assert.isTrue(Option.isSome(missing.detail) && !missing.detail.value.includes('\n') && missing.detail.value.length > 0)
      }),
    ),
  )

  /** A fixture whose origin answers as its hooks say. */
  const hooked = Effect.gen(function* () {
    const made = yield* fixture
    const { queue, lander, origin, own, push, earlierRepo } = made
    const fs = yield* FileSystem.FileSystem
    const repo = `${queue}/git`
    yield* earlierRepo
    yield* own('100')
    const pusher = yield* push('100')
    const token = yield* pusher.begin(9, 'host-a', 'l-x', 900)

    return {
      ...made,
      repo,
      land: (sha: string) => pusher.verify(`LANDED ${token} ${sha}`, token, lander),
      hook: Effect.fnUntraced(function* (name: string, script: string) {
        yield* fs.makeDirectory(`${origin}/hooks`, { recursive: true })
        yield* fs.writeFileString(`${origin}/hooks/${name}`, `#!/bin/sh\n${script}\n`)
        yield* fs.chmod(`${origin}/hooks/${name}`, 0o755)
      }),
    }
  })

  it.live('pushes without reading main first, so an origin that cannot be read still takes a landing', () =>
    live(
      Effect.gen(function* () {
        const { run, root, repo, sha: first, verified, originMain, land, hook } = yield* hooked
        yield* run(root, ['--git-dir', repo, 'config', 'remote.origin.uploadpack', `${root}/no-such-program`])
        assert.deepStrictEqual((yield* land(first)).why, Option.none())
        assert.strictEqual(yield* originMain, first)
        assert.strictEqual(yield* run(root, ['--git-dir', repo, 'rev-parse', 'origin/main']), first, 'the drift check reads main here')
        // A push that fails there cannot say why.
        yield* hook('pre-receive', 'exit 1')
        assert.deepStrictEqual((yield* land(yield* verified('j.txt'))).why, Option.some('cannot-fetch-origin'))
        assert.strictEqual(yield* originMain, first)
      }),
    ),
  )

  it.live('takes one dropped connection without another gate, and pushes nothing to an origin that keeps refusing', () =>
    live(
      Effect.gen(function* () {
        const { root, sha, originMain, land, hook } = yield* hooked
        const before = yield* originMain
        yield* hook('pre-receive', 'exit 1')
        assert.deepStrictEqual((yield* land(sha)).why, Option.some('push-refused'))
        assert.strictEqual(yield* originMain, before)
        yield* hook('pre-receive', `[ -f ${root}/tried ] && exit 0; : > ${root}/tried; exit 1`)
        assert.deepStrictEqual((yield* land(sha)).why, Option.none())
        assert.strictEqual(yield* originMain, sha)
      }),
    ),
  )

  it.live('knows a push whose answer was lost: the commit is on main, so it is not gated again', () =>
    live(
      Effect.gen(function* () {
        const { root, sha, originMain, land, hook } = yield* hooked
        // The first try never arrives, the second moves main and loses its answer.
        yield* hook('pre-receive', `[ -f ${root}/tried ] && exit 0; : > ${root}/tried; exit 1`)
        yield* hook('post-receive', 'kill -9 $PPID')
        assert.deepStrictEqual((yield* land(sha)).why, Option.none())
        assert.strictEqual(yield* originMain, sha)
      }),
    ),
  )

  // Planted fault: with one read deciding after a failed push, both cases answer `cannot-fetch-origin` for a landed commit.
  it.live('knows a push whose answer and next read of main were both lost, on the first try and on the second', () =>
    live(
      Effect.gen(function* () {
        const { run, root, repo, verified, originMain, land, hook } = yield* hooked
        // Origin takes pushes and never answers a read.
        yield* run(root, ['--git-dir', repo, 'config', 'remote.origin.uploadpack', `${root}/no-such-program`])
        yield* hook('post-receive', 'kill -9 $PPID')
        const first = yield* verified('i.txt')
        assert.deepStrictEqual((yield* land(first)).why, Option.none())
        assert.strictEqual(yield* originMain, first)
        yield* hook('pre-receive', `[ -f ${root}/tried ] && exit 0; : > ${root}/tried; exit 1`)
        const second = yield* verified('j.txt')
        assert.deepStrictEqual((yield* land(second)).why, Option.none())
        assert.strictEqual(yield* originMain, second)
      }),
    ),
  )

  it("names a running gate's commits only from whole lines, and only once a READY verdict names them", () => {
    const verdict = 'VERDICT agent-imp-l-x READY (git batch of 1) abc123 gate 1m'
    const ready = (output: string) => LandedOutput.ready(LandedOutput.whole(output))
    assert.deepStrictEqual(ready('LANDED t abc123\n'), [], 'no verdict yet')
    assert.deepStrictEqual(ready(`LANDED t abc123\n${verdict}`), [], 'its verdict is still being written')
    assert.deepStrictEqual(ready(`LANDED t abc123\n${verdict}\nLANDED t de`), ['abc123'], 'the second sha is half written')
    assert.deepStrictEqual(ready(`LANDED t abc123\n${verdict.replace('READY', 'NOT_PUSHED')}\n`), [])
  })

  it.live('two lanes that turn green on the same main: one commit is pushed, and the other never reaches main unchecked', () =>
    live(
      Effect.gen(function* () {
        const { run, originMain, own, push, lander } = yield* fixture
        yield* own('100')
        const base = yield* originMain
        const commit = (name: string) =>
          Effect.gen(function* () {
            yield* run(lander, ['checkout', '-qB', name, base])
            yield* run(lander, ['commit', '-q', '--allow-empty', '-m', name])

            return yield* run(lander, ['rev-parse', 'HEAD'])
          })
        const shas = [yield* commit('one'), yield* commit('two')]
        const lanes = yield* Effect.forEach([1, 2], lane =>
          Effect.gen(function* () {
            const pusher = yield* push('100', () => true, lane)

            return { pusher, token: yield* pusher.begin(lane, 'host-a', `l-${String(lane)}`, 900), sha: shas[lane - 1] ?? '' }
          }),
        )
        const early = yield* Effect.forEach(lanes, ({ pusher, token, sha }) => pusher.publish(`LANDED ${token} ${sha}`, sha, token, lander), {
          concurrency: 'unbounded',
        })
        assert.isAtMost(early.filter(pushed => pushed).length, 1)
        // Each lane's gate ends: its verify says what main holds, whichever lane was first.
        const codes = yield* Effect.forEach(lanes, ({ pusher, token, sha }) => pusher.verify(`LANDED ${token} ${sha}`, token, lander))
        assert.deepStrictEqual(codes.map(result => Option.getOrElse(result.why, () => 'pushed')).toSorted(), ['main-moved', 'pushed'])
        const main = yield* originMain
        assert.include(shas, main)
        assert.strictEqual(yield* run(lander, ['rev-parse', `${main}^`]), base, 'main holds one gated commit on the main it was gated on')
      }),
    ),
  )

  it.live('publishes nothing early for a foreign token, a taken lease or a busy mutex, and says a published commit again without its lander', () =>
    live(
      Effect.gen(function* () {
        const { sha, originMain, own, push, lander, root } = yield* fixture
        yield* own('100')
        const pusher = yield* push('100')
        const token = yield* pusher.begin(7, 'host-a', 'l-x', 900)
        const before = yield* originMain
        const output = `LANDED ${token} ${sha}`
        assert.isFalse(yield* pusher.publish(`LANDED other ${sha}`, sha, token, lander))
        yield* own('200')
        assert.isFalse(yield* pusher.publish(output, sha, token, lander))
        const holder = yield* push('200')
        assert.isTrue(Option.isNone(yield* holder.acquire()))
        yield* own('100')
        assert.isFalse(yield* pusher.publish(output, sha, token, lander))
        assert.isTrue(Option.isSome(yield* pusher.acquire()), "the try released another pusher's mutex")
        assert.strictEqual(yield* originMain, before)
        yield* holder.release()
        assert.isTrue(yield* pusher.publish(output, sha, token, lander))
        assert.strictEqual(yield* originMain, sha)
        // The lander dies before its batch ends: the commit is on main, so its lines are not gated again.
        const result = yield* pusher.verify(output, token, `${root}/gone`)
        assert.deepStrictEqual([result.code, result.pushed], [0, [sha]])
      }),
    ),
  )

  it.live('holds one pusher at a time, takes over a dead holder and gives up after the wait', () =>
    live(
      Effect.gen(function* () {
        const { push } = yield* fixture
        const first = yield* push('100')
        assert.isTrue(Option.isNone(yield* first.acquire()))
        const second = yield* push('200')
        const from = yield* Clock.currentTimeMillis
        const busy = yield* second.acquire()
        assert.strictEqual((yield* Clock.currentTimeMillis) - from, 119_500, 'one try each half second for two minutes')
        assert.isTrue(Option.isSome(busy) && busy.value.includes('push mutex held by 100'))
        const rescuer = yield* push('300', holder => holder !== '100')
        assert.isTrue(Option.isNone(yield* rescuer.acquire()), 'a dead holder is taken over')
        yield* first.release()
        yield* rescuer.release()
        assert.isTrue(Option.isNone(yield* second.acquire()), 'released, the next pusher takes it at once')
      }),
    ),
  )

  // Planted fault: a pusher that keeps its mutex when the shared store refuses the turn blocks this host's other lane.
  it.live('on a shared queue it pushes in the store’s turn only, and gives both locks back', () =>
    live(
      Effect.gen(function* () {
        const { push } = yield* fixture
        const answers: Array<'granted' | 'waiting' | 'lost'> = ['waiting', 'granted', 'lost']
        const given: Array<string> = []
        const turn: PushTurnPort = { take: Effect.sync(() => answers.shift() ?? 'waiting'), give: Effect.sync(() => void given.push('given')) }
        const shared = yield* push('100', () => true, 1, turn)
        const other = yield* push('200')
        assert.isTrue(Option.isNone(yield* shared.acquire()), 'another host pushed first: it waited for its turn')
        yield* shared.release()
        assert.deepStrictEqual(given, ['given'])
        const lost = yield* shared.acquire()
        assert.isTrue(Option.isSome(lost) && lost.value.includes('lease'), 'a batch whose lease ended pushes nothing')
        assert.isTrue(Option.isNone(yield* other.acquire()), 'the refused pusher left the mutex free')
        yield* other.release()
        const from = yield* Clock.currentTimeMillis
        const late = yield* shared.acquire()
        assert.strictEqual((yield* Clock.currentTimeMillis) - from, 119_500, 'one question each half second for two minutes')
        assert.isTrue(Option.isSome(late) && late.value.includes('no push turn within 120s'))
      }),
    ),
  )
})
