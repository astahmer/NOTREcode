import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Array, Clock, Effect, FileSystem, Option, Path, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { vi } from 'vitest'
import { LaneGate, makeLandingLane } from '../src/landing-lane.ts'
import { makeLandingLedger } from '../src/landing-ledger.ts'
import { makeLandingPush } from '../src/landing-push.ts'
import { makeLandingVerdicts } from '../src/landing-verdicts.ts'

/**
 * One batch on one lane (integration-queue-step2 S6b) against a scratch origin and a lander that runs here: its gate is
 * a scripted stand-in for land-git.sh. Every remote script the lane would send is recorded, never run, so nothing here
 * can end a real gate on this machine; only the read-only step listing runs, against the scratch gates folder.
 */
const consumer = '4242'
const limits = { budget: 600, pollSeconds: 30, graceSeconds: 60, verdictSeconds: 0, tickMillis: 20 }

/**
 * Each case here builds its own git repositories and runs its gate through bash, and some scenarios' gates are slow on
 * purpose (a `sleep 2` twice, a split's fresh budget). That is 3-6 s of real work on an idle host, so the file names its
 * own budget: the gate's own waits are what these tests assert, and no clock can shorten a subprocess.
 */
vi.setConfig({ testTimeout: 30_000 })

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-lane-' })
  const env = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make('git', [...args], { cwd, stdin: 'ignore', env, extendEnv: true }))
      const out = yield* Stream.mkString(Stream.decodeText(handle.stdout))
      yield* handle.exitCode

      return out.trim()
    }).pipe(Effect.scoped)
  const origin = path.join(root, 'origin.git')
  const lander = path.join(root, 'lander')
  const queue = path.join(root, 'q')
  const gates = path.join(root, 'gates')
  yield* fs.makeDirectory(path.join(queue, 'consumer.lock'), { recursive: true })
  yield* fs.makeDirectory(path.join(queue, 'probe'), { recursive: true })
  yield* fs.makeDirectory(gates, { recursive: true })
  yield* fs.writeFileString(path.join(queue, 'consumer.lock', 'owner'), `${consumer} host 0 run\n`)
  yield* fs.writeFileString(path.join(queue, 'probe', 'host-a'), '0|ok\n')
  yield* fs.writeFileString(
    path.join(queue, 'probe', 'host-a.env'),
    `LANDER_CLONE=${lander}\nLANDER_GATES=${gates}\nLANDER_GATES_FILE=${path.join(root, 'gates.jsonl')}\nLANDER_KNOWN_REDS=${path.join(root, 'known-reds.txt')}\n`,
  )
  yield* git(root, ['init', '-q', '--bare', origin])
  yield* git(root, ['init', '-q', '-b', 'main', lander])
  yield* fs.writeFileString(path.join(lander, 'a.txt'), 'a\n')
  yield* git(lander, ['add', '-A'])
  yield* git(lander, ['commit', '-qm', 'base'])
  yield* git(lander, ['remote', 'add', 'origin', origin])
  yield* git(lander, ['push', '-q', 'origin', 'main'])
  // The stand-in gate: what it prints is chosen by <root>/scenario.
  const script = path.join(root, 'land-git.sh')
  yield* fs.writeFileString(
    script,
    [
      '#!/usr/bin/env bash',
      `export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t; cd '${lander}'`,
      `case $(cat '${root}/scenario') in`,
      '  green|mismatch) git checkout -qB _lander main && date +%s%N >"f-$1" && git add -A && git commit -qm "$1" && sha=$(git rev-parse HEAD)',
      '    tok=$LANDQ_TOKEN; [ "$(cat ' + `'${root}/scenario'` + ')" = mismatch ] && tok=foreign',
      '    echo "LANDED $tok $sha"; echo \'GATE_RECORD {"v":1,"verdict":"READY"}\'; echo "VERDICT agent-imp-$1 READY (git batch of 1) $sha gate 1m" ;;',
      '  half) echo "BATCH_FAILED gate=tests {}"; echo "LANDED $LANDQ_TOKEN ffffffffffffffffffffffffffffffffffffffff"; echo "VERDICT agent-imp-$1 READY (git batch of 1) ffff gate 1m"',
      '    git checkout -qB _lander main && date +%s%N >"f-$2" && git add -A && git commit -qm "$2" && sha=$(git rev-parse HEAD)',
      '    echo "LANDED $LANDQ_TOKEN $sha"; echo "VERDICT agent-imp-$2 READY (git batch of 1) $sha gate 1m" ;;',
      '  peer) git checkout -qB _lander main && date +%s%N >"f-$1" && git add -A && git commit -qm "$1" && sha=$(git rev-parse HEAD)',
      '    for b in "${@:2}"; do echo "VERDICT agent-imp-$b PEER_CONFLICT f.txt (with $1)"; done',
      '    echo "LANDED $LANDQ_TOKEN $sha"; echo \'GATE_RECORD {"v":1,"verdict":"READY"}\'; echo "VERDICT agent-imp-$1 READY (git batch of 1) $sha gate 1m" ;;',
      '  pair) git checkout -qB _lander main && for b in "$@"; do date +%s%N >"f-$b" && git add -A && git commit -qm "$b" && sha=$(git rev-parse HEAD)',
      '    echo "LANDED $LANDQ_TOKEN $sha"; echo "VERDICT agent-imp-$b READY (git batch of $#) $sha gate 1m"; done ;;',
      '  refused) echo \'GATE_RECORD {"v":1,"verdict":"NOT_PUSHED"}\'; echo "VERDICT agent-imp-$1 NOT_PUSHED agent-imp-$1 gate=tests first=reds" ;;',
      '  bisect-slow) echo "BATCH_FAILED gate=tests {}"; sleep 2',
      '    for b in "$@"; do echo \'GATE_RECORD {"v":1,"verdict":"NOT_PUSHED"}\'; echo "VERDICT agent-imp-$b NOT_PUSHED agent-imp-$b gate=tests first=reds"; sleep 2; done ;;',
      '  silent) exit 255 ;;',
      `  quiet) exec sleep 30 ;;`,
      `  ended-silent) : >'${gates}/tests.cmd'; echo 0 >'${gates}/tests.rc'; exec sleep 30 ;;`,
      `  ended-late) : >'${gates}/typecheck.cmd'; echo 0 >'${gates}/typecheck.rc'; : >'${gates}/tests.cmd'; echo 0 >'${gates}/tests.rc'; sleep 4`,
      '    git checkout -qB _lander main && date +%s%N >"f-$1" && git add -A && git commit -qm "$1" && sha=$(git rev-parse HEAD)',
      '    echo "LANDED $LANDQ_TOKEN $sha"; echo \'GATE_RECORD {"v":1,"verdict":"READY"}\'; echo "VERDICT agent-imp-$1 READY (git batch of 1) $sha gate 1m" ;;',
      '  split-late) sleep 2; echo "BATCH_FAILED gate=tests {}"',
      '    for b in "$@"; do sleep 2; echo \'GATE_RECORD {"v":1,"verdict":"NOT_PUSHED"}\'; echo "VERDICT agent-imp-$b NOT_PUSHED agent-imp-$b gate=tests first=reds"; done ;;',
      `  slow) : >'${gates}/typecheck.cmd'; : >'${gates}/typecheck.rc'; : >'${gates}/tests.cmd'; exec sleep 30 ;;`,
      `  red-slow) : >'${gates}/system.cmd'; echo 1 >'${gates}/system.rc'; printf 'stdout | p/stub.system.test.ts > prints a fake run\\n FAIL  p/stub.system.test.ts > what the stub printed\\n\\n⎯⎯⎯ Failed Tests 2 ⎯⎯⎯\\n\\n FAIL  |system| p/a.system.test.ts > a > b\\n FAIL  p/c.system.test.ts > c 12ms\\n\\n Test Files  2 failed (2)\\n' >'${gates}/system.log'; : >'${gates}/tests.cmd'; echo 0 >'${gates}/tests.rc'; exec sleep 30 ;;`,
      'esac',
      '',
    ].join('\n'),
  )
  const sent: Array<string> = []
  const ledger = yield* makeLandingLedger({ directory: queue })
  const lane = (
    overrides: Partial<typeof limits> = {},
    deleteLanded: Option.Option<{ readonly script: string; readonly repo: string; readonly log: string; readonly jjRepo: string }> = Option.none(),
    spareFailed: Option.Option<(why: string) => Effect.Effect<void>> = Option.none(),
  ) =>
    Effect.gen(function* () {
      const pusher = yield* makeLandingPush({
        directory: queue,
        repo: path.join(queue, 'git'),
        origin: Option.some(origin),
        lane: 1,
        consumerPid: consumer,
        alive: () => Effect.succeed(true),
        pushWaitSeconds: 1,
        fetchBackoffSeconds: 0,
      })

      return yield* makeLandingLane({
        directory: queue,
        ledger,
        pusher,
        verdicts: makeLandingVerdicts({ ledger, guard: Option.none(), main: '', spare: Option.isSome(spareFailed) }),
        lane: 1,
        host: { name: 'host-a', config: '/l/lander.conf', command: `bash ${script}`, ssh: 'host-a', local: true },
        limits: { ...limits, ...overrides },
        run: remote =>
          Effect.sync(() => {
            sent.push(remote)
            return false
          }),
        read: remote =>
          Effect.gen(function* () {
            sent.push(remote)
            const handle = yield* spawner.spawn(ChildProcess.make('bash', ['-c', remote], { stdin: 'ignore' }))
            const out = yield* Stream.mkString(Stream.decodeText(handle.stdout))
            yield* handle.exitCode

            return out.trim()
          }).pipe(
            Effect.scoped,
            Effect.orElseSucceed(() => ''),
          ),
        remote: clone => clone,
        appendRemote: () => Effect.void,
        logFile: path.join(root, 'land-queue.log'),
        spareFailed,
        deleteLanded,
      })
    })
  const scenario = (name: string) => fs.writeFileString(path.join(root, 'scenario'), name)
  const events = (seq: number) => Effect.map(ledger.rows, rows => Array.filter(rows, row => row.seq === seq).map(row => `${row.state} ${row.detail}`))

  return { fs, path, root, queue, gates, git, origin, lander, lane, scenario, events, sent, spawner }
})

const live = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('fleet lane', () => {
  it('builds the gate command as the shell does, and turns pushed records READY to PUSHED', () => {
    const host = { name: 'h', config: '/c', command: 'bash /b/land-git.sh', ssh: 'h', local: false }
    const command = LaneGate.command({ token: 't1', host, mode: 'alone', branches: ['l-a', 'l-b'] })
    assert.isTrue(command.startsWith('LANDQ_TOKEN=t1 LANDER_CONFIG=/c LAND_SHARD_ABOVE=0 $(command -v systemd-inhibit'))
    assert.isTrue(command.includes('--why=landq-gate:l-a,l-b --mode=block)'))
    assert.isTrue(command.endsWith(' bash /b/land-git.sh l-a l-b '))
    const stamped = LaneGate.command({
      token: 't1',
      host,
      mode: 'alone',
      branches: ['l-a', 'l-b'],
      workItems: [
        { branch: 'l-a', items: ['bbbb0002'] },
        { branch: 'l-b', items: [] },
      ],
    })
    assert.isTrue(stamped.startsWith("LAND_WORK_ITEMS='l-a=bbbb0002' LANDQ_TOKEN=t1 "))
    assert.deepStrictEqual(LaneGate.records('x\nGATE_RECORD {"verdict":"READY"}\ny', true), ['{"verdict":"PUSHED"}'])
    assert.strictEqual(
      LaneGate.over({ budget: 600, running: LaneGate.stepsEnded, verdictSeconds: 180 }),
      'gate over its 600 s budget, after every step ended, no verdict 180 s later, after landing what it had',
    )
    assert.strictEqual(
      LaneGate.over({ budget: 600, running: '', verdictSeconds: 180 }),
      'gate over its 600 s budget, with no step state read from the lander, after landing what it had',
    )
  })

  it("drops a line's previous-refusal reds once the line was pushed or cancelled after that refusal, and only then", () => {
    const row = (seq: number, branch: string, state: 'queued' | 'refused' | 'pushed' | 'cancelled') => ({ seq, at: '', branch, state, detail: '' })
    const rows = [
      row(1, 'l-pushed', 'refused'),
      row(2, 'l-pushed', 'pushed'),
      row(3, 'l-cancelled', 'refused'),
      row(4, 'l-cancelled', 'cancelled'),
      row(5, 'l-requeued', 'cancelled'),
      row(6, 'l-requeued', 'refused'),
      row(7, 'l-requeued', 'queued'),
      row(8, 'l-new', 'queued'),
    ]
    const branches = ['l-pushed', 'l-cancelled', 'l-requeued', 'l-new']
    assert.deepStrictEqual(LaneGate.staleRefusals({ rows, branches }), ['l-pushed', 'l-cancelled'])
    const host = { name: 'h', config: '/c', command: 'bash /b/land-git.sh', ssh: 'h', local: false }
    const command = LaneGate.command({ token: 't1', host, mode: 'selected', branches, regateDrop: ['l-pushed', 'l-cancelled'] })
    assert.isTrue(command.startsWith("LANDQ_TOKEN=t1 LANDER_CONFIG=/c LAND_REGATE_DROP='l-pushed l-cancelled' $(command -v systemd-inhibit"))
  })

  it.live('pushes a verified commit fast-forward, records it pushed, appends its gate record and leaves the trailer', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, queue, git, origin, lane, scenario, events } = yield* fixture
        yield* scenario('green')
        const trailer = yield* (yield* lane()).land('selected', [{ seq: 1, branch: 'l-a' }])
        const pushed = yield* git(origin, ['rev-parse', 'main'])
        const rows = yield* events(1)
        assert.lengthOf(rows, 1)
        assert.strictEqual(rows[0], `pushed (git batch of 1) ${pushed} gate 1m`)
        assert.strictEqual((yield* fs.readFileString(path.join(root, 'gates.jsonl'))).trim(), '{"v":1,"verdict":"PUSHED"}')
        assert.isTrue(Option.isSome(trailer) && (yield* fs.readFileString(trailer.value)).includes(' PUSHED '))
        assert.isFalse(yield* fs.exists(path.join(queue, 'push.lane1.lock')))
      }),
    ),
  )

  it.live('delete_landed deletes a pushed line on origin and, with delete_landed_jj, forgets its local jj bookmarks', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, git, origin, lander, lane, scenario, spawner } = yield* fixture
        const jj = (cwd: string, args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make('jj', [...args], {
                cwd,
                stdin: 'ignore',
                env: { JJ_USER: 't', JJ_EMAIL: 't@t', JJ_CONFIG: path.join(root, 'no-jj-config.toml') },
                extendEnv: true,
              }),
            )
            const out = yield* Stream.mkString(Stream.decodeText(handle.stdout))
            yield* handle.exitCode

            return out.trim()
          }).pipe(Effect.scoped)
        for (const branch of ['l-a', 'autofix-l-a', 'l-other']) yield* git(lander, ['push', '-q', 'origin', `main:refs/heads/${branch}`])
        const local = path.join(root, 'local')
        yield* fs.makeDirectory(local)
        yield* jj(local, ['git', 'init'])
        for (const bookmark of ['l-a', 'autofix-l-a', 'l-other']) yield* jj(local, ['bookmark', 'create', bookmark, '-r', '@'])
        yield* scenario('green')
        const script = new URL('../../../tooling/land-queue/delete-landed.ts', import.meta.url).pathname
        const log = path.join(root, 'delete-landed.log')
        yield* (yield* lane({}, Option.some({ script, repo: lander, log, jjRepo: local }))).land('selected', [{ seq: 9, branch: 'l-a' }])

        const heads = yield* git(origin, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
        assert.deepStrictEqual(heads.split('\n').toSorted(), ['l-other', 'main'])
        const bookmarks = yield* jj(local, ['bookmark', 'list', '-T', 'name ++ "\\n"'])
        assert.deepStrictEqual(bookmarks.split('\n'), ['l-other'], yield* fs.readFileString(log))
        assert.include(yield* fs.readFileString(log), 'FORGOT l-a autofix-l-a')
      }),
    ),
  )

  for (const batch of [
    { name: 'one of two lines left out by a peer conflict', scenario: 'peer', branches: ['l-a', 'l-b'], kept: ['l-b'] },
    { name: 'every line but one left out by a peer conflict', scenario: 'peer', branches: ['l-a', 'l-b', 'l-c'], kept: ['l-b', 'l-c'] },
    { name: 'no conflict', scenario: 'pair', branches: ['l-a', 'l-b'], kept: [] },
  ])
    it.live(`a pushed batch deletes only the branches its push carried: ${batch.name}`, () =>
      live(
        Effect.gen(function* () {
          const { fs, path, root, git, origin, lander, lane, scenario, events } = yield* fixture
          for (const branch of batch.branches) yield* git(lander, ['push', '-q', 'origin', `main:refs/heads/${branch}`])
          yield* scenario(batch.scenario)
          const script = new URL('../../../tooling/land-queue/delete-landed.ts', import.meta.url).pathname
          const log = path.join(root, 'delete-landed.log')
          yield* (yield* lane({}, Option.some({ script, repo: lander, log, jjRepo: '' }))).land(
            'selected',
            batch.branches.map((branch, index) => ({ seq: 9 + index, branch })),
          )

          for (const [index, branch] of batch.branches.entries())
            assert.match(
              (yield* events(9 + index)).at(-1) ?? '',
              batch.kept.includes(branch) ? /^queued requeued after a conflict with its batch peer/u : /^pushed /u,
            )
          const heads = yield* git(origin, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
          assert.deepStrictEqual(heads.split('\n').toSorted(), [...batch.kept, 'main'], yield* fs.readFileString(log))
        }),
      ),
    )

  it.live('a lander that answers nothing is a host failure: probe forgotten, host down, batch requeued', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, queue, lane, scenario, events } = yield* fixture
        yield* scenario('silent')
        const trailer = yield* (yield* lane()).land('selected', [{ seq: 2, branch: 'l-b' }])
        assert.isTrue(Option.isNone(trailer))
        assert.deepStrictEqual(yield* events(2), ['host-failed lander host-a answered nothing (ssh 255)', 'queued requeued after a host failure'])
        assert.isFalse(yield* fs.exists(path.join(queue, 'probe', 'host-a')))
        assert.isTrue((yield* fs.readFileString(path.join(queue, 'down', 'host-a'))).endsWith(' ssh 255\n'))
      }),
    ),
  )

  it.live('a spare lander that answers nothing records its failure and requeues the line, never toward a refusal', () =>
    live(
      Effect.gen(function* () {
        const { lane, scenario, events } = yield* fixture
        yield* scenario('silent')
        const failures: Array<string> = []
        const spare = yield* lane(
          {},
          Option.none(),
          Option.some(why => Effect.sync(() => void failures.push(why))),
        )
        yield* spare.land('selected', [{ seq: 2, branch: 'l-b' }])
        yield* spare.land('selected', [{ seq: 2, branch: 'l-b' }])
        yield* spare.land('selected', [{ seq: 2, branch: 'l-b' }])
        assert.deepStrictEqual(
          failures,
          Array.makeBy(3, () => 'lander host-a answered nothing (ssh 255)'),
        )
        assert.deepStrictEqual((yield* events(2)).at(-1), 'queued requeued after a spare lander failed')
      }),
    ),
  )

  it.live('records a refusal with no push and keeps its honest gate record', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, lane, scenario, events } = yield* fixture
        yield* scenario('refused')
        yield* (yield* lane()).land('selected', [{ seq: 3, branch: 'l-c' }])
        assert.deepStrictEqual(yield* events(3), ['refused NOT_PUSHED (full reds: landq.sh log 3) agent-imp-l-c gate=tests first=reds'])
        assert.strictEqual((yield* fs.readFileString(path.join(root, 'gates.jsonl'))).trim(), '{"v":1,"verdict":"NOT_PUSHED"}')
      }),
    ),
  )

  it.live('past its budget the gate is told to land what it has, ended after the grace, names the step it timed out at, and refuses a lone line', () =>
    live(
      Effect.gen(function* () {
        const { lane, scenario, events, sent } = yield* fixture
        yield* scenario('slow')
        yield* (yield* lane({ budget: 1, pollSeconds: 0, graceSeconds: 0 })).land('selected', [{ seq: 4, branch: 'l-d' }])
        const [failed = '', refused = ''] = yield* events(4)
        assert.match(failed, /^host-failed gate over its 1 s budget, timed out at step tests \d+s, after landing what it had$/u)
        assert.match(refused, /^refused gate over its budget alone: split the line/u)
        assert.isTrue(sent.some(remote => remote.endsWith("/landq.deadline'")))
        assert.isTrue(sent.some(remote => remote.includes('/tmp/land-git.lock/pid')))
      }),
    ),
  )

  it.live('past its budget and grace a gate whose steps have all ended gets the verdict wait, and its late verdict is pushed', () =>
    live(
      Effect.gen(function* () {
        const { git, origin, lane, scenario, events } = yield* fixture
        yield* scenario('ended-late')
        yield* (yield* lane({ budget: 1, pollSeconds: 0, graceSeconds: 0, verdictSeconds: 30 })).land('selected', [{ seq: 15, branch: 'l-o' }])
        const pushed = yield* git(origin, ['rev-parse', 'main'])
        assert.deepStrictEqual(yield* events(15), [`pushed (git batch of 1) ${pushed} gate 1m`])
      }),
    ),
  )

  it.live('past its budget and grace a gate whose step state reads empty gets no verdict wait: an empty read is never "ended"', () =>
    live(
      Effect.gen(function* () {
        const { lane, scenario, events } = yield* fixture
        yield* scenario('quiet')
        const start = yield* Clock.currentTimeMillis
        yield* (yield* lane({ budget: 1, pollSeconds: 0, graceSeconds: 0, verdictSeconds: 30 })).land('selected', [{ seq: 16, branch: 'l-p' }])
        assert.isBelow((yield* Clock.currentTimeMillis) - start, 15_000)
        const [failed = ''] = yield* events(16)
        assert.strictEqual(failed, 'host-failed gate over its 1 s budget, with no step state read from the lander, after landing what it had')
      }),
    ),
  )

  it.live('a gate whose steps have all ended but that never prints a verdict is still killed once the verdict wait runs out', () =>
    live(
      Effect.gen(function* () {
        const { lane, scenario, events } = yield* fixture
        yield* scenario('ended-silent')
        const start = yield* Clock.currentTimeMillis
        yield* (yield* lane({ budget: 1, pollSeconds: 0, graceSeconds: 0, verdictSeconds: 2 })).land('selected', [{ seq: 17, branch: 'l-q' }])
        const took = (yield* Clock.currentTimeMillis) - start
        assert.isAtLeast(took, 3_000)
        assert.isBelow(took, 15_000)
        const [failed = ''] = yield* events(17)
        assert.strictEqual(failed, 'host-failed gate over its 1 s budget, after every step ended, no verdict 2 s later, after landing what it had')
      }),
    ),
  )

  it.live('a batch that fails after its deadline splits: its bisection gates get a fresh budget instead of the kill', () =>
    live(
      Effect.gen(function* () {
        const { lane, scenario, events } = yield* fixture
        yield* scenario('split-late')
        yield* (yield* lane({ budget: 1, pollSeconds: 0, graceSeconds: 3 })).land('selected', [
          { seq: 18, branch: 'l-r' },
          { seq: 19, branch: 'l-s' },
        ])
        assert.deepStrictEqual(yield* events(18), ['refused NOT_PUSHED (full reds: landq.sh log 18) agent-imp-l-r gate=tests first=reds'])
        assert.deepStrictEqual(yield* events(19), ['refused NOT_PUSHED (full reds: landq.sh log 19) agent-imp-l-s gate=tests first=reds'])
      }),
    ),
  )

  it.live('past its budget a lone line whose system or tests step already went red is refused naming the red test, not a host failure', () =>
    live(
      Effect.gen(function* () {
        const { lane, scenario, events } = yield* fixture
        yield* scenario('red-slow')
        yield* (yield* lane({ budget: 1, pollSeconds: 0, graceSeconds: 0 })).land('selected', [{ seq: 6, branch: 'l-f' }])
        assert.deepStrictEqual(yield* events(6), [
          'refused red before its 1 s budget ran out: system p/a.system.test.ts > a > b (+1 more, gate-logs/system.log on host-a; not checked against main)',
        ])
      }),
    ),
  )

  it.live("past its budget a red already in main's known reds is dropped, and a test main's rerun passed is named not red on main", () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, gates, lane, scenario, events } = yield* fixture
        yield* scenario('red-slow')
        yield* fs.writeFileString(path.join(gates, 'main.sha'), 'abc\n')
        yield* fs.writeFileString(
          path.join(root, 'known-reds.txt'),
          'main abc 2026-12-18 05:00:00\nchecked p/a.system.test.ts\nchecked p/c.system.test.ts\nred p/a.system.test.ts > a > b\n',
        )
        yield* (yield* lane({ budget: 1, pollSeconds: 0, graceSeconds: 0 })).land('selected', [{ seq: 9, branch: 'l-i' }])
        assert.deepStrictEqual(yield* events(9), [
          'refused red before its 1 s budget ran out: system p/c.system.test.ts > c (gate-logs/system.log on host-a; not red on main)',
        ])
      }),
    ),
  )

  // 2026-12-22 (seq 2903): served-view-swap was refused as "not red on main" because a known-reds file existed; main's
  // check had never run it, and the lander's own rerun on main found it red ten seconds after the refusal.
  it.live('past its budget a test that never ran on main is not checked against main, whatever the known reds file holds', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, gates, lane, scenario, events } = yield* fixture
        yield* scenario('red-slow')
        yield* fs.writeFileString(path.join(gates, 'main.sha'), 'abc\n')
        yield* fs.writeFileString(
          path.join(root, 'known-reds.txt'),
          'main abc 2026-12-18 05:00:00\nchecked *\nchecked p/x.test.ts\nred p/a.system.test.ts > a > b\n',
        )
        yield* (yield* lane({ budget: 1, pollSeconds: 0, graceSeconds: 0 })).land('selected', [{ seq: 11, branch: 'l-k' }])
        assert.deepStrictEqual(yield* events(11), [
          'refused red before its 1 s budget ran out: system p/c.system.test.ts > c (gate-logs/system.log on host-a; not checked against main)',
        ])
      }),
    ),
  )

  it.live("past its budget a test checked on another main than the gate's is not checked against main", () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, gates, lane, scenario, events } = yield* fixture
        yield* scenario('red-slow')
        yield* fs.writeFileString(path.join(gates, 'main.sha'), 'def\n')
        yield* fs.writeFileString(
          path.join(root, 'known-reds.txt'),
          'main abc 2026-12-18 05:00:00\nchecked p/c.system.test.ts\nred p/a.system.test.ts > a > b\n',
        )
        yield* (yield* lane({ budget: 1, pollSeconds: 0, graceSeconds: 0 })).land('selected', [{ seq: 12, branch: 'l-l' }])
        assert.deepStrictEqual(yield* events(12), [
          'refused red before its 1 s budget ran out: system p/c.system.test.ts > c (gate-logs/system.log on host-a; not checked against main)',
        ])
      }),
    ),
  )

  it.live('past its budget a rerun on main still going is named, and its result is left to the known reds', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, gates, lane, scenario, events } = yield* fixture
        yield* scenario('red-slow')
        yield* fs.writeFileString(path.join(gates, 'main.sha'), 'abc\n')
        yield* fs.writeFileString(path.join(gates, 'main-rerun.pid'), `${String(process.pid)}\n`)
        yield* fs.writeFileString(path.join(root, 'known-reds.txt'), 'main abc 2026-12-18 05:00:00\nred p/a.system.test.ts > a > b\n')
        yield* (yield* lane({ budget: 1, pollSeconds: 0, graceSeconds: 0 })).land('selected', [{ seq: 13, branch: 'l-m' }])
        assert.deepStrictEqual(yield* events(13), [
          'refused red before its 1 s budget ran out: system p/c.system.test.ts > c (gate-logs/system.log on host-a; main rerun still running, its result goes to known reds)',
        ])
      }),
    ),
  )

  it.live('past its budget a lone line whose only red the rerun on main found red too is never refused for it: the budget split takes it', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, gates, lane, scenario, events } = yield* fixture
        yield* scenario('red-slow')
        yield* fs.writeFileString(path.join(gates, 'main.sha'), 'abc\n')
        yield* fs.writeFileString(
          path.join(root, 'known-reds.txt'),
          'main abc 2026-12-18 05:00:00\nchecked p/a.system.test.ts\nchecked p/c.system.test.ts\nred p/a.system.test.ts > a > b\nred p/c.system.test.ts > c\n',
        )
        yield* (yield* lane({ budget: 1, pollSeconds: 0, graceSeconds: 0 })).land('selected', [{ seq: 14, branch: 'l-n' }])
        const [failed = '', refused = ''] = yield* events(14)
        assert.match(failed, /^host-failed gate over its 1 s budget, /u)
        assert.match(refused, /^refused gate over its budget alone: split the line/u)
      }),
    ),
  )

  it.live('past its budget a lone line whose only reds are red on main is refused for its budget, never for them', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, lane, scenario, events } = yield* fixture
        yield* scenario('red-slow')
        yield* fs.writeFileString(
          path.join(root, 'known-reds.txt'),
          'main abc 2026-12-18 05:00:00\nred p/a.system.test.ts > a > b\nred p/c.system.test.ts > c\n',
        )
        yield* (yield* lane({ budget: 1, pollSeconds: 0, graceSeconds: 0 })).land('selected', [{ seq: 10, branch: 'l-j' }])
        const [failed = '', refused = ''] = yield* events(10)
        assert.match(failed, /^host-failed gate over its 1 s budget, /u)
        assert.match(refused, /^refused gate over its budget alone: split the line/u)
      }),
    ),
  )

  it.live('past its budget a batch with a red step still splits: the red cannot be pinned on one line', () =>
    live(
      Effect.gen(function* () {
        const { lane, scenario, events } = yield* fixture
        yield* scenario('red-slow')
        yield* (yield* lane({ budget: 1, pollSeconds: 0, graceSeconds: 0 })).land('selected', [
          { seq: 7, branch: 'l-g' },
          { seq: 8, branch: 'l-h' },
        ])
        const [failed = ''] = yield* events(7)
        assert.match(failed, /^host-failed gate over its 1 s budget, /u)
      }),
    ),
  )

  it.live('a batch that splits gives each bisection gate its own budget instead of killing the gates after the first', () =>
    live(
      Effect.gen(function* () {
        const { lane, scenario, events } = yield* fixture
        yield* scenario('bisect-slow')
        yield* (yield* lane({ budget: 3, pollSeconds: 0, graceSeconds: 0 })).land('selected', [
          { seq: 11, branch: 'l-k' },
          { seq: 12, branch: 'l-l' },
        ])
        assert.deepStrictEqual(yield* events(11), ['refused NOT_PUSHED (full reds: landq.sh log 11) agent-imp-l-k gate=tests first=reds'])
        assert.deepStrictEqual(yield* events(12), ['refused NOT_PUSHED (full reds: landq.sh log 12) agent-imp-l-l gate=tests first=reds'])
      }),
    ),
  )

  it.live('a bisected batch that pushed its second half requeues the first half it could not push, never as a lander fault', () =>
    live(
      Effect.gen(function* () {
        const { git, origin, lane, scenario, events } = yield* fixture
        yield* scenario('half')
        yield* (yield* lane()).land('selected', [
          { seq: 13, branch: 'l-m' },
          { seq: 14, branch: 'l-n' },
        ])
        const [requeued = '', ...rest] = yield* events(13)
        assert.lengthOf(rest, 0)
        // git's own reason rides along, one line: `fetch-failed` alone hid why cachyos refused #2925's commit.
        assert.match(requeued, /^queued verified commit not pushed: fetch-failed \(git: [^\n]+\); re-gating$/u)
        const pushed = yield* git(origin, ['rev-parse', 'main'])
        assert.deepStrictEqual(yield* events(14), [`pushed (git batch of 1) ${pushed} gate 1m`])
      }),
    ),
  )

  it.live('a foreign token is never pushed: requeued once, refused the second time', () =>
    live(
      Effect.gen(function* () {
        const { git, origin, lane, scenario, events } = yield* fixture
        const before = yield* git(origin, ['rev-parse', 'main'])
        yield* scenario('mismatch')
        yield* (yield* lane()).land('selected', [{ seq: 5, branch: 'l-e' }])
        yield* (yield* lane()).land('selected', [{ seq: 5, branch: 'l-e' }])
        assert.deepStrictEqual(yield* events(5), [
          'queued verified commit not pushed: token-mismatch; re-gating',
          'refused verified commit not pushed twice (token-mismatch)',
        ])
        assert.strictEqual(yield* git(origin, ['rev-parse', 'main']), before)
      }),
    ),
  )
})
