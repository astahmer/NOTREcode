import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LandedOutput, makeLandingPush } from '../src/landing-push.ts'

/**
 * Publication (integration-queue-step2 S4) against a scratch origin and a scratch lander clone: a verified commit is
 * pushed fast-forward only under this lane's token and this consumer's lock, a foreign token or a taken lock pushes
 * nothing, a moved main re-gates, and one pusher holds the mutex at a time.
 */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-push-' })
  const run = (cwd: string, args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make('git', [...args], {
          cwd,
          stdin: 'ignore',
          env: { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
          extendEnv: true,
        }),
      )
      const out = yield* Stream.mkString(Stream.decodeText(handle.stdout))
      yield* handle.exitCode

      return out.trim()
    }).pipe(Effect.scoped)
  const origin = path.join(root, 'origin.git')
  const lander = path.join(root, 'lander')
  const queue = path.join(root, 'q')
  yield* fs.makeDirectory(queue, { recursive: true })
  yield* run(root, ['init', '-q', '--bare', origin])
  yield* run(root, ['init', '-q', '-b', 'main', lander])
  yield* fs.writeFileString(path.join(lander, 'a.txt'), 'a\n')
  yield* run(lander, ['add', '-A'])
  yield* run(lander, ['commit', '-qm', 'base'])
  yield* run(lander, ['remote', 'add', 'origin', origin])
  yield* run(lander, ['push', '-q', 'origin', 'main'])
  /** The lander's verified commit on `_lander`, on top of origin's main. */
  const verified = (file: string) =>
    Effect.gen(function* () {
      yield* run(lander, ['checkout', '-qB', '_lander'])
      yield* fs.writeFileString(path.join(lander, file), `${file}\n`)
      yield* run(lander, ['add', '-A'])
      yield* run(lander, ['commit', '-qm', file])
      return yield* run(lander, ['rev-parse', 'HEAD'])
    })
  const originMain = run(origin, ['rev-parse', 'main'])
  const own = (pid: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.join(queue, 'consumer.lock'), { recursive: true })
      yield* fs.writeFileString(path.join(queue, 'consumer.lock', 'owner'), `${pid} host 0 run\n`)
    })
  const push = (pid: string, alive: (pid: string) => boolean = () => true) =>
    makeLandingPush({
      directory: queue,
      repo: path.join(queue, 'git'),
      origin: Option.some(origin),
      lane: 1,
      consumerPid: pid,
      alive: holder => Effect.succeed(alive(holder)),
      pushWaitSeconds: 1,
      fetchBackoffSeconds: 0,
    })

  return { run, root, queue, lander, origin, verified, originMain, own, push }
})

const live = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('fleet push', () => {
  it('reads the LANDED commits and token and promotes only the pushed READY verdicts', () => {
    const output =
      'LANDED t1 aaa\nLANDED t1 bbb\nLANDED t1 aaa\nVERDICT agent-imp-x READY (git batch of 1) aaa gate 1m\nVERDICT agent-imp-y READY (git batch of 1) bbb gate 1m'
    assert.deepStrictEqual(LandedOutput.shas(output), ['aaa', 'bbb'])
    assert.strictEqual(LandedOutput.token(output), 't1')
    assert.include(LandedOutput.promote(output, ['aaa']), 'agent-imp-x PUSHED (git')
    assert.include(LandedOutput.promote(output, ['aaa']), 'agent-imp-y READY (git')
  })

  it.effect('pushes a verified commit fast-forward under its own token and lock', () =>
    live(
      Effect.gen(function* () {
        const { verified, originMain, own, push, lander } = yield* fixture
        yield* own('100')
        const pusher = yield* push('100')
        const token = yield* pusher.begin(7, 'host-a', 'l-x', 900)
        assert.isTrue(yield* pusher.ours(token))
        const sha = yield* verified('b.txt')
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

  it.effect('pushes nothing for a foreign token, a taken lock or a batch the lander refused', () =>
    live(
      Effect.gen(function* () {
        const { verified, originMain, own, push, lander } = yield* fixture
        yield* own('100')
        const pusher = yield* push('100')
        const token = yield* pusher.begin(7, 'host-a', 'l-x', 900)
        const before = yield* originMain
        const sha = yield* verified('c.txt')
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
        const { run, verified, originMain, own, push, lander } = yield* fixture
        yield* own('100')
        const pusher = yield* push('100')
        const token = yield* pusher.begin(7, 'host-a', 'l-x', 900)
        const sha = yield* verified('d.txt')
        // Another lane pushed first: origin's main is no longer an ancestor of the verified commit.
        yield* run(lander, ['checkout', '-qB', 'other', 'main'])
        yield* run(lander, ['commit', '-q', '--allow-empty', '-m', 'other lane'])
        yield* run(lander, ['push', '-q', 'origin', 'other:main'])
        const moved = yield* originMain
        const result = yield* pusher.verify(`LANDED ${token} ${sha}`, token, lander)
        assert.deepStrictEqual([result.code, result.why, result.pushed], [1, Option.some('main-moved'), []])
        assert.strictEqual(yield* originMain, moved)
        const failed = yield* pusher.verify(`LANDED ${token} ${'f'.repeat(40)}`, token, lander)
        assert.deepStrictEqual([failed.code, failed.why], [1, Option.some('fetch-failed')])
        // A bisected batch: the first half's commit fails, the second half's pushes; the batch still names the failure.
        const next = yield* verified('e.txt')
        const half = yield* pusher.verify(`LANDED ${token} ${'f'.repeat(40)}\nLANDED ${token} ${next}`, token, lander)
        assert.deepStrictEqual([half.code, half.why, half.pushed], [1, Option.some('fetch-failed'), [next]])
      }),
    ),
  )

  it.live("fetches a verified commit the lander's clone no longer advertises, and names git's error when the fetch fails", () =>
    live(
      Effect.gen(function* () {
        const { run, root, queue, lander, origin, verified, originMain, own, push } = yield* fixture
        // The consumer's repo speaks protocol 0, as an ssh fetch can: there a clone without allowAnySHA1InWant refuses any
        // sha no ref names (2026-12-22: #2925 READY on cachyos, then `_lander` moved to the next bisection gate).
        yield* run(root, ['init', '-q', '--bare', `${queue}/git`])
        yield* run(root, ['--git-dir', `${queue}/git`, 'remote', 'add', 'origin', origin])
        yield* run(root, ['--git-dir', `${queue}/git`, 'config', 'protocol.version', '0'])
        yield* run(lander, ['config', 'uploadpack.allowAnySHA1InWant', 'false'])
        yield* own('100')
        const pusher = yield* push('100')
        const token = yield* pusher.begin(8, 'host-a', 'l-x', 900)
        const sha = yield* verified('g.txt')
        yield* run(lander, ['checkout', '-qB', '_lander', 'main'])
        yield* run(lander, ['commit', '-q', '--allow-empty', '-m', 'next bisection gate'])
        const result = yield* pusher.verify(`LANDED ${token} ${sha}`, token, lander)
        assert.deepStrictEqual([result.code, result.why, result.pushed], [0, Option.none(), [sha]])
        assert.strictEqual(yield* originMain, sha)
        const missing = yield* pusher.verify(`LANDED ${token} ${'f'.repeat(40)}`, token, lander)
        assert.deepStrictEqual([missing.code, missing.why], [1, Option.some('fetch-failed')])
        assert.isTrue(Option.isSome(missing.detail) && !missing.detail.value.includes('\n') && missing.detail.value.length > 0)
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
        const busy = yield* second.acquire()
        assert.isTrue(Option.isSome(busy) && busy.value.includes('push mutex held by 100'))
        const rescuer = yield* push('300', holder => holder !== '100')
        assert.isTrue(Option.isNone(yield* rescuer.acquire()), 'a dead holder is taken over')
        yield* first.release()
        yield* rescuer.release()
        assert.isTrue(Option.isNone(yield* second.acquire()), 'released, the next pusher takes it at once')
      }),
    ),
  )
})
