import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Array, Clock, Duration, Effect, Fiber, FileSystem, Option, Path, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { vi } from 'vitest'
import { LaneGate, makeLandingLane } from '../src/landing-lane.ts'
import { makeLandingLedger } from '../src/landing-ledger.ts'
import { makeLandingPush } from '../src/landing-push.ts'
import { makeLandingVerdicts } from '../src/landing-verdicts.ts'
import { gitRunner, readyRepositories } from './ready-repositories.ts'

/**
 * One batch on one lane (integration-queue-step2 S6b) against a scratch origin and a lander that runs here: its gate is
 * a scripted stand-in for land-git.sh. Every remote script the lane would send is recorded, never run, so nothing here
 * can end a real gate on this machine; only the read-only step listing runs, against the scratch gates folder.
 */
const consumer = '4242'
const limits = { budget: 600, pollSeconds: 30, graceSeconds: 60, verdictSeconds: 0, tickMillis: 20 }

/**
 * Each case runs its gate through bash, and some scenarios' gates are slow on purpose (a `sleep 2` twice, a split's
 * fresh budget). That is 3-6 s of real work on an idle host, so the file names its own budget: the gate's own waits are
 * what these tests assert, and no clock can shorten a subprocess. The cases wait far more than they compute, so ten run
 * side by side instead of Vitest's five; more would eat the one-second budgets' margin on a loaded host.
 */
vi.setConfig({ testTimeout: 30_000, maxConcurrency: 10 })

const copyRepositories = readyRepositories()

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-lane-' })
  const git = yield* gitRunner
  const { origin, lander } = yield* copyRepositories(root)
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
      // The first line lands; the second is gated only once origin's main holds the first, which `early` then says.
      '  split) echo "BATCH_FAILED gate=tests {}"; git checkout -qB _lander main && date +%s%N >"f-$1" && git add -A && git commit -qm "$1" && sha=$(git rev-parse HEAD)',
      '    echo "LANDED $LANDQ_TOKEN $sha"; echo "VERDICT agent-imp-$1 READY (git batch of 1) $sha gate 1m"',
      `    for _ in $(seq 1 150); do git fetch -q origin main; [ "$(git rev-parse FETCH_HEAD)" = "$sha" ] && { : >'${root}/early'; break; }; sleep 0.1; done`,
      `    while [ -f '${root}/hold' ]; do sleep 0.1; done`,
      `    if [ -f '${root}/second-red' ]; then echo "VERDICT agent-imp-$2 NOT_PUSHED agent-imp-$2 gate=tests first=reds"; else`,
      '    date +%s%N >"f-$2" && git add -A && git commit -qm "$2" && sha=$(git rev-parse HEAD); echo "LANDED $LANDQ_TOKEN $sha"; echo "VERDICT agent-imp-$2 READY (git batch of 1) $sha gate 1m"; fi ;;',
      // Another lane pushes while this gate runs, every time.
      '  outrun) git fetch -q origin main && git checkout -qB _lander FETCH_HEAD && date +%s%N >"f-$1" && git add -A && git commit -qm "$1" && sha=$(git rev-parse HEAD)',
      `    git push -q origin "$(git commit-tree -p FETCH_HEAD -m other 'FETCH_HEAD^{tree}'):refs/heads/main"`,
      '    echo "LANDED $LANDQ_TOKEN $sha"; echo "VERDICT agent-imp-$1 READY (git batch of 1) $sha gate 1m" ;;',
      '  refused) echo \'GATE_RECORD {"v":1,"verdict":"NOT_PUSHED"}\'; echo "VERDICT agent-imp-$1 NOT_PUSHED agent-imp-$1 gate=tests first=reds" ;;',
      '  bisect-slow) echo "BATCH_FAILED gate=tests {}"; sleep 2',
      '    for b in "$@"; do echo \'GATE_RECORD {"v":1,"verdict":"NOT_PUSHED"}\'; echo "VERDICT agent-imp-$b NOT_PUSHED agent-imp-$b gate=tests first=reds"; sleep 2; done ;;',
      '  silent) exit 255 ;;',
      `  quiet) exec sleep 30 ;;`,
      `  held) : >'${root}/started'; while [ ! -f '${root}/release' ]; do sleep 0.1; done`,
      '    git checkout -qB _lander main && date +%s%N >"f-$1" && git add -A && git commit -qm "$1" && sha=$(git rev-parse HEAD)',
      '    echo "LANDED $LANDQ_TOKEN $sha"; echo \'GATE_RECORD {"v":1,"verdict":"READY"}\'; echo "VERDICT agent-imp-$1 READY (git batch of 1) $sha gate 1m" ;;',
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
  // A stand-in ssh for a remote lander: it runs the remote command here. `<root>/drop-after` runs the command, then
  // drops the session (exit 255); `<root>/drop-before` drops it before the command runs. Each marker serves one call.
  // `<root>/down` is a dead link for as long as it exists: every session fails, and one in progress drops (its command,
  // its own process group, is ended as sshd ends it on a hang-up).
  const ssh = path.join(root, 'ssh')
  yield* fs.writeFileString(
    ssh,
    [
      '#!/usr/bin/env bash',
      `if [ -f '${root}/drop-before' ]; then rm -f '${root}/drop-before'; exit 255; fi`,
      `[ -f '${root}/down' ] && exit 255`,
      'set -m; bash -c "${@: -1}" & c=$!',
      `while kill -0 $c 2>/dev/null; do if [ -f '${root}/down' ]; then kill -TERM -- -$c 2>/dev/null; exit 255; fi; sleep 0.1; done`,
      'wait $c; rc=$?',
      `if [ -f '${root}/drop-after' ]; then rm -f '${root}/drop-after'; exit 255; fi`,
      'exit $rc',
      '',
    ].join('\n'),
  )
  yield* fs.chmod(ssh, 0o755)
  const sent: Array<string> = []
  const ledger = yield* makeLandingLedger({ directory: queue })
  const lane = (
    overrides: Partial<typeof limits> = {},
    deleteLanded: Option.Option<{ readonly script: string; readonly repo: string; readonly log: string; readonly jjRepo: string }> = Option.none(),
    spareFailed: Option.Option<(why: string) => Effect.Effect<void>> = Option.none(),
    /** Reached through the stand-in ssh instead of run here. */
    remote = false,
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
        host: { name: 'host-a', config: '/l/lander.conf', command: `bash ${script}`, ssh: 'host-a', local: !remote },
        ssh,
        limits: { ...limits, ...overrides },
        // Only a detached gate's own stop runs: it names the scratch gate by its files under this fixture's root.
        run: remote =>
          Effect.gen(function* () {
            sent.push(remote)
            if (!remote.startsWith('b=') && !remote.startsWith('bash -c ')) return false
            // A dead link reaches nothing.
            if (yield* fs.exists(path.join(root, 'down'))) return false
            const handle = yield* spawner.spawn(ChildProcess.make('bash', ['-c', remote], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }))

            return (yield* handle.exitCode) === 0
          }).pipe(
            Effect.scoped,
            Effect.orElseSucceed(() => false),
          ),
        read: remote =>
          Effect.gen(function* () {
            sent.push(remote)
            // A lander that does not answer: its reads come back empty.
            if (yield* fs.exists(path.join(root, 'mute'))) return ''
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

  return { fs, path, root, queue, gates, git, origin, lander, lane, scenario, events, sent, spawner, ledger }
})

/** Polls for a file the detached gate (another OS process) writes, at most `seconds`. */
const appears = (file: string, seconds: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const until = (yield* Clock.currentTimeMillis) + seconds * 1000
    while ((yield* Clock.currentTimeMillis) < until) {
      if (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))) return true
      // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the gate runs detached in another OS process and its marker file is the only readiness signal; no Deferred or TestClock reaches across it
      yield* Effect.sleep(Duration.millis(50))
    }

    return false
  })

const live = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

/** Concurrent: each case has its own root, repositories, queue and gate, and spends its time waiting on that gate. */
describe.concurrent('fleet lane', () => {
  it('builds the gate command as the shell does, and turns pushed records READY to PUSHED', () => {
    const host = { name: 'h', config: '/c', command: 'bash /b/land-git.sh', ssh: 'h', local: false }
    const command = LaneGate.command({ token: 't1', host, mode: 'alone', branches: ['l-a', 'l-b'] })
    assert.isTrue(command.startsWith('LANDQ_TOKEN=t1 LANDER_CONFIG=/c LAND_PUSH_WAIT=30 LAND_SHARD_ABOVE=0 $(command -v systemd-inhibit'))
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
    assert.isTrue(command.startsWith("LANDQ_TOKEN=t1 LANDER_CONFIG=/c LAND_PUSH_WAIT=30 LAND_REGATE_DROP='l-pushed l-cancelled' $(command -v systemd-inhibit"))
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

  it.live('a launch whose ssh dropped after the gate started follows the gate the lander runs, and pushes it', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, git, origin, lane, scenario, events } = yield* fixture
        yield* scenario('green')
        yield* fs.writeFileString(path.join(root, 'drop-after'), '')
        const trailer = yield* (yield* lane({}, Option.none(), Option.none(), true)).land('selected', [{ seq: 2, branch: 'l-b' }])
        assert.isFalse(yield* fs.exists(path.join(root, 'drop-after')), 'the launch never went through the dropping ssh')
        assert.isTrue(Option.isSome(trailer))
        assert.deepStrictEqual(yield* events(2), [`pushed (git batch of 1) ${yield* git(origin, ['rev-parse', 'main'])} gate 1m`])
      }),
    ),
  )

  it.live('a launch whose ssh dropped before the gate started is a host failure: the lander says the gate is gone', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, queue, git, origin, lane, scenario, events } = yield* fixture
        const base = yield* git(origin, ['rev-parse', 'main'])
        yield* scenario('green')
        yield* fs.writeFileString(path.join(root, 'drop-before'), '')
        const trailer = yield* (yield* lane({}, Option.none(), Option.none(), true)).land('selected', [{ seq: 2, branch: 'l-b' }])
        assert.isTrue(Option.isNone(trailer))
        assert.deepStrictEqual(yield* events(2), ['host-failed lander host-a answered nothing (ssh 255)', 'queued requeued after a host failure'])
        assert.strictEqual(yield* git(origin, ['rev-parse', 'main']), base)
        assert.isFalse(yield* fs.exists(path.join(queue, 'stop', 'host-a')), 'a gate the lander says is gone was kept to stop')
      }),
    ),
  )

  it.live('a launch whose ssh dropped on a lander that then answers nothing is a host failure, and its gate is stopped at the next contact', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, queue, git, origin, lane, scenario, events, spawner } = yield* fixture
        yield* scenario('held')
        yield* fs.writeFileString(path.join(root, 'drop-after'), '')
        yield* fs.writeFileString(path.join(root, 'mute'), '')
        const remote = yield* lane({}, Option.none(), Option.none(), true)
        assert.isTrue(Option.isNone(yield* remote.land('selected', [{ seq: 2, branch: 'l-b' }])))
        assert.deepStrictEqual(yield* events(2), ['host-failed lander host-a answered nothing (ssh 255)', 'queued requeued after a host failure'])
        assert.isTrue(yield* appears(path.join(root, 'started'), 15), 'the launch that dropped never started its gate')
        const pending = (yield* fs.readFileString(path.join(queue, 'stop', 'host-a'))).trim()
        const attach = pending.replace(/^'|'$/gu, '')
        assert.isFalse(yield* fs.exists(`${attach}.rc`), 'the unanswered gate ended before it was stopped')
        const held = (yield* fs.readFileString(`${attach}.pid`)).trim()
        // The lander answers again: the next launch there stops the unanswered gate first, then gates its own line.
        yield* fs.remove(path.join(root, 'mute'))
        yield* scenario('green')
        yield* remote.land('selected', [{ seq: 3, branch: 'l-c' }])
        const probe = yield* spawner.spawn(ChildProcess.make('bash', ['-c', `kill -0 ${held} 2>/dev/null`], { stdin: 'ignore' }))
        assert.notStrictEqual(yield* probe.exitCode, 0, 'the unanswered gate was never stopped')
        assert.isFalse(yield* fs.exists(`${attach}.pid`), 'the stopped gate left its files on the lander')
        assert.isFalse(yield* fs.exists(path.join(queue, 'stop', 'host-a')))
        assert.deepStrictEqual(yield* events(3), [`pushed (git batch of 1) ${yield* git(origin, ['rev-parse', 'main'])} gate 1m`])
      }),
    ),
  )

  /**
   * A follow that ends unanswered: the lander may still run the gate, holding its lock and a slot. The base is kept in
   * stop/<host> and, once the lander answers again, stopped before the next launch there.
   */
  const unansweredFollow = (
    name: string,
    cut: (t: { readonly root: string; readonly fs: FileSystem.FileSystem; readonly path: Path.Path }) => Effect.Effect<void, unknown>,
    reattach: boolean,
  ) =>
    it.live(name, () =>
      live(
        Effect.gen(function* () {
          const { fs, path, root, queue, git, origin, lane, scenario, events, ledger, spawner } = yield* fixture
          yield* scenario('held')
          yield* ledger.append(2, 'l-b', 'running', 'batch of 1 on host-a (lane 1) mode=selected')
          let land = Effect.forkChild((yield* lane({}, Option.none(), Option.none(), true)).land('selected', [{ seq: 2, branch: 'l-b' }]))
          let running = yield* land
          assert.isTrue(yield* appears(path.join(root, 'started'), 15), 'the gate never started')
          if (reattach) {
            // The consumer restarts; the fresh one re-attaches to the gate while the lander no longer answers.
            const [token = '', , , at = ''] = (yield* fs.readFileString(path.join(queue, 'push.lane1.lock'))).split('\t')
            yield* Fiber.interrupt(running)
            yield* cut({ root, fs, path })
            land = Effect.forkChild(
              (yield* lane({}, Option.none(), Option.none(), true)).land(
                'selected',
                [{ seq: 2, branch: 'l-b' }],
                Option.some({ token, startedAt: Number(at) }),
              ),
            )
            running = yield* land
          } else yield* cut({ root, fs, path })
          assert.isTrue(Option.isNone(yield* Fiber.join(running)))
          assert.deepStrictEqual((yield* events(2)).slice(-2), ['host-failed lander host-a answered nothing (ssh 255)', 'queued requeued after a host failure'])
          const kept = (yield* fs.readFileString(path.join(queue, 'stop', 'host-a')).pipe(Effect.orElseSucceed(() => ''))).trim()
          assert.notStrictEqual(kept, '', 'the unanswered gate was not kept to stop')
          const attach = kept.split('\n')[0]?.replace(/^'|'$/gu, '') ?? ''
          const held = (yield* fs.readFileString(`${attach}.pid`)).trim()
          const alive = Effect.scoped(
            Effect.flatMap(spawner.spawn(ChildProcess.make('bash', ['-c', `kill -0 ${held} 2>/dev/null`], { stdin: 'ignore' })), handle => handle.exitCode),
          )
          assert.strictEqual(yield* alive, 0, 'the unanswered gate ended before the lander answered again')
          // The link comes back: the next launch there stops the old gate first, then gates its own line.
          yield* fs.remove(path.join(root, 'down'), { force: true })
          yield* fs.remove(path.join(root, 'mute'), { force: true })
          yield* scenario('green')
          yield* (yield* lane({}, Option.none(), Option.none(), true)).land('selected', [{ seq: 3, branch: 'l-c' }])
          assert.notStrictEqual(yield* alive, 0, 'the unanswered gate was never stopped')
          assert.isFalse(yield* fs.exists(`${attach}.pid`), 'the stopped gate left its files on the lander')
          assert.isFalse(yield* fs.exists(path.join(queue, 'stop', 'host-a')))
          assert.deepStrictEqual(yield* events(3), [`pushed (git batch of 1) ${yield* git(origin, ['rev-parse', 'main'])} gate 1m`])
        }),
      ),
    )
  const down = (t: { readonly root: string; readonly fs: FileSystem.FileSystem; readonly path: Path.Path }) =>
    t.fs.writeFileString(t.path.join(t.root, 'down'), '')
  unansweredFollow(
    'a follow whose link dies while the gate runs keeps the gate to stop, and the next launch there stops it first',
    t => Effect.andThen(down(t), t.fs.writeFileString(t.path.join(t.root, 'mute'), '')),
    false,
  )
  unansweredFollow('a follow that dropped five times while the lander says the gate runs keeps the gate to stop', down, false)
  unansweredFollow(
    'a re-attached gate whose lander does not answer is kept to stop, and the next launch there stops it first',
    t => Effect.andThen(down(t), t.fs.writeFileString(t.path.join(t.root, 'mute'), '')),
    true,
  )

  it.live('a pid file naming another live process is no gate: probe says gone, and stop signals nothing', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, spawner } = yield* fixture
        const other = yield* spawner.spawn(ChildProcess.make('sleep', ['30'], { stdin: 'ignore' }))
        const base = path.join(root, 'reused')
        yield* fs.writeFileString(`${base}.pid`, `${String(other.pid)}\n`)
        const bash = (script: string) =>
          Effect.scoped(
            Effect.flatMap(spawner.spawn(ChildProcess.make('bash', ['-c', script], { stdin: 'ignore' })), handle =>
              Effect.zipWith(Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode, out => out.trim()),
            ),
          )
        assert.strictEqual(yield* bash(LaneGate.probe(LaneGate.quote(base))), 'gone')
        yield* bash(LaneGate.stop(LaneGate.quote(base)))
        yield* bash(LaneGate.stopAndClear(LaneGate.quote(base)))
        const ended = Effect.map(Effect.timeoutOption(other.exitCode.pipe(Effect.exit), Duration.millis(500)), Option.isSome)
        assert.isFalse(yield* ended, 'a process the pid file named but that is no gate was signalled')
      }),
    ),
  )

  it.live('a launch ends only once the lander can tell its gate from any other process', () =>
    live(
      Effect.gen(function* () {
        const { path, root, spawner } = yield* fixture
        const base = LaneGate.attachBase(path.join(root, 'starting'), '1797887482-777-1-5')
        // The gate's output is a pipe nobody reads yet: opening it holds the forked shell right before it becomes the gate,
        // for as long as the case wants. Twenty looks later the launch must still wait, or what it started must be known.
        const script = `b=${base}; mkdir -p "$(dirname "$b")"; mkfifo "$b.out" "$b.hold"
          bash -c "$1" & l=$!
          for n in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do state=$(bash -c "$2"); done
          kill -0 $l 2>/dev/null && echo waits || echo "ended: $state"
          cat "$b.out" >/dev/null & wait $l; echo "launch $?"; bash -c "$2"; echo >"$b.hold"; wait`
        const said = yield* Effect.scoped(
          Effect.flatMap(
            spawner.spawn(
              ChildProcess.make('bash', ['-c', script, 'bash', LaneGate.launch(base, `read -r _ <${base.slice(0, -1)}.hold'`), LaneGate.probe(base)], {
                stdin: 'ignore',
              }),
            ),
            handle => Stream.mkString(Stream.decodeText(handle.stdout)),
          ),
        )
        assert.deepStrictEqual(said.trim().split('\n'), ['waits', 'launch 0', 'running'])
      }),
    ),
  )

  it.live('a gate that dies before it named itself, or never starts, ends the launch with its own exit and leaves nothing', () =>
    live(
      Effect.gen(function* () {
        const { path, root, spawner } = yield* fixture
        const base = LaneGate.attachBase(path.join(root, 'dead'), '1797887482-777-1-5')
        // First a `nohup` that dies at once, then an output nobody ever reads, so the gate can never start.
        const script = `b=${base}; mkdir -p "$(dirname "$b")" "$1/bin"; printf '#!/bin/sh\\nexit 1\\n' >"$1/bin/nohup"; chmod +x "$1/bin/nohup"
          PATH="$1/bin:$PATH" bash -c "$2"; echo "died $?"; [ -e "$b.pid" ] && echo "left a pid"
          rm -f "$b.out"; mkfifo "$b.out"; bash -c "$2"; echo "held $?"; [ -e "$b.pid" ] && echo "left a pid"
          ps -ax -ww -o command= | grep -F 'dead-attach/1797887482-777-1-5' | grep -qE '^(nohup )?bash -c (set -m|echo)' && echo "left a process"
          [ -e "$1/gate-ran" ] && echo "the gate ran"; echo end`
        const said = yield* Effect.scoped(
          Effect.flatMap(
            spawner.spawn(ChildProcess.make('bash', ['-c', script, 'bash', root, LaneGate.launch(base, `touch ${root}/gate-ran`, 5)], { stdin: 'ignore' })),
            handle => Stream.mkString(Stream.decodeText(handle.stdout)),
          ),
        )
        assert.deepStrictEqual(said.trim().split('\n'), ['died 253', 'held 253', 'end'])
      }),
    ),
  )

  it.live('a lander where no gate can start is a host failure that says so, and the line is queued again', () =>
    live(
      Effect.gen(function* () {
        const { fs, gates, lane, events } = yield* fixture
        yield* fs.writeFileString(`${gates}-attach`, 'a file where the folder of detached gates belongs\n')
        yield* (yield* lane()).land('selected', [{ seq: 2, branch: 'l-b' }])
        assert.deepStrictEqual(yield* events(2), [
          'host-failed lander host-a answered nothing (its gate never started)',
          'queued requeued after a host failure',
        ])
      }),
    ),
  )

  it.live("a take-over stops the old owner's detached gates by their pid files, and no other consumer's", () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, spawner } = yield* fixture
        const gates = path.join(root, 'owner-gates')
        const bash = (script: string) =>
          Effect.scoped(
            Effect.flatMap(
              spawner.spawn(ChildProcess.make('bash', ['-c', script], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })),
              handle => handle.exitCode,
            ),
          )
        const old = LaneGate.attachBase(gates, '1797887482-777-1-5')
        const other = LaneGate.attachBase(gates, '1797887482-7770-2-6')
        yield* bash(LaneGate.launch(old, 'exec sleep 30'))
        yield* bash(LaneGate.launch(other, 'exec sleep 30'))
        const unquote = (base: string) => base.replace(/^'|'$/gu, '')
        assert.isTrue(yield* appears(`${unquote(old)}.pid`, 5))
        assert.isTrue(yield* appears(`${unquote(other)}.pid`, 5))
        const otherPid = (yield* fs.readFileString(`${unquote(other)}.pid`)).trim()
        const oldPid = (yield* fs.readFileString(`${unquote(old)}.pid`)).trim()
        assert.strictEqual(yield* bash(LaneGate.stopOwnedBy(gates, '777')), 0)
        assert.notStrictEqual(yield* bash(`kill -0 ${oldPid} 2>/dev/null`), 0, "the old owner's gate still runs")
        assert.isFalse(yield* fs.exists(`${unquote(old)}.pid`), "the old owner's gate left its files")
        assert.strictEqual(yield* bash(`kill -0 ${otherPid} 2>/dev/null`), 0, "another consumer's gate was stopped")
        yield* bash(LaneGate.stopAndClear(other))
      }),
    ),
  )

  it.live("stopping a detached gate ends its whole process group: no child or grandchild of the gate's command survives", () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, spawner } = yield* fixture
        const base = LaneGate.quote(path.join(root, 'tree'))
        const command = `bash -c 'sleep 30 & echo $! >${root}/grandchild; wait' & echo $! >${root}/child; wait`
        const bash = (script: string) =>
          Effect.scoped(
            Effect.flatMap(
              spawner.spawn(ChildProcess.make('bash', ['-c', script], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })),
              handle => handle.exitCode,
            ),
          )
        assert.strictEqual(yield* bash(LaneGate.launch(base, command)), 0)
        assert.isTrue(yield* appears(path.join(root, 'grandchild'), 5), 'the gate never started its grandchild')
        const pids = [path.join(root, 'tree.pid'), path.join(root, 'child'), path.join(root, 'grandchild')]
        const alive = Effect.map(
          Effect.forEach(pids, file => Effect.flatMap(fs.readFileString(file), pid => bash(`kill -0 ${pid.trim()} 2>/dev/null`))),
          codes => codes.filter(code => code === 0).length,
        )
        assert.strictEqual(yield* alive, 3)
        yield* bash(LaneGate.stop(base))
        assert.isTrue(yield* appears(path.join(root, 'tree.rc'), 5), 'the wrapper never wrote its exit code')
        // A process the TERM ended is reaped by its parent or init a moment later; a survivor still runs after 5 s.
        const until = (yield* Clock.currentTimeMillis) + 5000
        let left = yield* alive
        while (left > 0 && (yield* Clock.currentTimeMillis) < until) {
          // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the stopped processes are other OS processes; their end is only seen by probing them
          yield* Effect.sleep(Duration.millis(50))
          left = yield* alive
        }
        assert.strictEqual(left, 0, 'a process of the stopped gate survived')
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
        assert.deepStrictEqual(rest, [], requeued)
        // git's own reason rides along, one line: `fetch-failed` alone hid why cachyos refused #2925's commit.
        assert.match(requeued, /^queued verified commit not pushed: fetch-failed \(git: [^\n]+\); re-gating$/u)
        const pushed = yield* git(origin, ['rev-parse', 'main'])
        assert.deepStrictEqual(yield* events(14), [`pushed (git batch of 1) ${pushed} gate 1m`])
      }),
    ),
  )

  for (const second of ['green', 'red'])
    it.live(`a split batch's green half is on main while the other half is still gated, which ends ${second}`, () =>
      live(
        Effect.gen(function* () {
          const { fs, path, root, git, origin, lane, scenario, events } = yield* fixture
          const base = yield* git(origin, ['rev-parse', 'main'])
          yield* scenario('split')
          if (second === 'red') yield* fs.writeFileString(path.join(root, 'second-red'), '')
          yield* (yield* lane()).land('selected', [
            { seq: 15, branch: 'l-o' },
            { seq: 16, branch: 'l-p' },
          ])
          assert.isTrue(yield* fs.exists(path.join(root, 'early')), 'the green half waited for the whole batch')
          const main = yield* git(origin, ['rev-parse', 'main'])
          const first = second === 'red' ? main : yield* git(origin, ['rev-parse', 'main^'])
          assert.strictEqual(yield* git(origin, ['rev-parse', `${first}^`]), base)
          // Recorded once, when the batch ended.
          assert.deepStrictEqual(yield* events(15), [`pushed (git batch of 1) ${first} gate 1m`])
          assert.deepStrictEqual(
            yield* events(16),
            second === 'red'
              ? ['refused NOT_PUSHED (full reds: landq.sh log 16) agent-imp-l-p gate=tests first=reds']
              : [`pushed (git batch of 1) ${main} gate 1m`],
          )
        }),
      ),
    )

  it.live('a consumer that dies after it pushed a green half finds that half on main and closes its line, never gating it again', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, queue, git, origin, lane, scenario, events, ledger } = yield* fixture
        const lines = [
          { seq: 17, branch: 'l-q' },
          { seq: 18, branch: 'l-r' },
        ]
        const running = 'batch of 2 on host-a (lane 1) mode=selected'
        yield* Effect.forEach(lines, line => ledger.append(line.seq, line.branch, 'running', running))
        yield* scenario('split')
        yield* fs.writeFileString(path.join(root, 'hold'), '')
        const first = yield* Effect.forkChild((yield* lane()).land('selected', lines))
        assert.isTrue(yield* appears(path.join(root, 'early'), 15), 'the green half was never pushed')
        const [token = '', , , at = ''] = (yield* fs.readFileString(path.join(queue, 'push.lane1.lock'))).split('\t')
        yield* Fiber.interrupt(first)
        const half = yield* git(origin, ['rev-parse', 'main'])
        assert.deepStrictEqual(yield* events(17), [`running ${running}`], 'the ledger does not say it was pushed yet')
        yield* fs.remove(path.join(root, 'hold'))
        yield* (yield* lane()).land('selected', lines, Option.some({ token, startedAt: Number(at) }))
        assert.deepStrictEqual(yield* events(17), [`running ${running}`, `pushed (git batch of 1) ${half} gate 1m`])
        const main = yield* git(origin, ['rev-parse', 'main'])
        assert.deepStrictEqual(yield* events(18), [`running ${running}`, `pushed (git batch of 1) ${main} gate 1m`])
        assert.strictEqual(yield* git(origin, ['log', '--format=%s', 'main']), 'l-r\nl-q\nbase')
      }),
    ),
  )

  it.live('a green line another lane outruns every time is gated again, never refused for it, and never pushed on a main it was not gated on', () =>
    live(
      Effect.gen(function* () {
        const { git, origin, lane, scenario, events } = yield* fixture
        yield* scenario('outrun')
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- three landings of one line, one after the other
        for (let round = 0; round < 3; round++) yield* (yield* lane()).land('selected', [{ seq: 6, branch: 'l-f' }])
        const regated = 'running re-gating on new main (lane 1, the other lane pushed first)'
        const requeued = 'queued verified commit not pushed: main-moved; re-gating'
        assert.deepStrictEqual(yield* events(6), [regated, requeued, regated, requeued, regated, requeued])
        assert.strictEqual(yield* git(origin, ['log', '--format=%s', 'main']), [...Array.replicate('other', 6), 'base'].join('\n'))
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

  it.live('a consumer that restarted mid-gate re-attaches to the gate it started, then pushes and records it once', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, queue, git, origin, lane, scenario, events, ledger } = yield* fixture
        yield* scenario('held')
        yield* ledger.append(1, 'l-a', 'running', 'batch of 1 on host-a (lane 1) mode=selected')
        const first = yield* Effect.forkChild((yield* lane()).land('selected', [{ seq: 1, branch: 'l-a' }]))
        assert.isTrue(yield* appears(path.join(root, 'started'), 15), 'the gate never started')
        const [token = '', , , at = ''] = (yield* fs.readFileString(path.join(queue, 'push.lane1.lock'))).split('\t')
        // The consumer dies here (a server restart): its follow of the gate ends, the gate on the lander does not.
        yield* Fiber.interrupt(first)
        const fresh = yield* lane()
        assert.strictEqual(yield* fresh.probe(token), 'running')
        yield* fs.writeFileString(path.join(root, 'release'), '')
        yield* fresh.land('selected', [{ seq: 1, branch: 'l-a' }], Option.some({ token, startedAt: Number(at) }))
        const pushed = yield* git(origin, ['rev-parse', 'main'])
        assert.deepStrictEqual(yield* events(1), ['running batch of 1 on host-a (lane 1) mode=selected', `pushed (git batch of 1) ${pushed} gate 1m`])
        // Its files on the lander go with the lane: nothing is left to re-attach to.
        assert.strictEqual(yield* fresh.probe(token), 'gone')
        assert.isFalse(yield* fs.exists(path.join(queue, 'push.lane1.lock')))
      }),
    ),
  )

  it.live('a consumer whose lease was taken while its gate ran pushes, records and clears nothing; the new owner lands it once', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, queue, git, origin, lane, scenario, events, ledger } = yield* fixture
        yield* scenario('held')
        yield* ledger.append(1, 'l-a', 'running', 'batch of 1 on host-a (lane 1) mode=selected')
        const base = yield* git(origin, ['rev-parse', 'main'])
        const owner = path.join(queue, 'consumer.lock', 'owner')
        const first = yield* Effect.forkChild((yield* lane()).land('selected', [{ seq: 1, branch: 'l-a' }]))
        assert.isTrue(yield* appears(path.join(root, 'started'), 15), 'the gate never started')
        const [token = '', , , at = ''] = (yield* fs.readFileString(path.join(queue, 'push.lane1.lock'))).split('\t')
        // Its heartbeat stalled and another consumer took the lease; then the gate ends and the first consumer wakes.
        yield* fs.writeFileString(owner, '5151 host 0 notre serve\n')
        yield* fs.writeFileString(path.join(root, 'release'), '')
        assert.isTrue(Option.isNone(yield* Fiber.join(first)))
        assert.strictEqual(yield* git(origin, ['rev-parse', 'main']), base, 'the consumer that lost its lease pushed')
        assert.deepStrictEqual(yield* events(1), ['running batch of 1 on host-a (lane 1) mode=selected'])
        assert.isTrue(yield* fs.exists(path.join(queue, 'push.lane1.lock')), 'it released a push lock that is no longer its own')
        const fresh = yield* lane()
        assert.strictEqual(yield* fresh.probe(token), 'ended', 'it cleared the gate the new owner follows')
        // The new owner (here the same pid again, so the fixture's pusher is its) re-attaches and lands it once.
        yield* fs.writeFileString(owner, `${consumer} host 0 run\n`)
        yield* fresh.land('selected', [{ seq: 1, branch: 'l-a' }], Option.some({ token, startedAt: Number(at) }))
        const pushed = yield* git(origin, ['rev-parse', 'main'])
        assert.notStrictEqual(pushed, base)
        assert.deepStrictEqual(yield* events(1), ['running batch of 1 on host-a (lane 1) mode=selected', `pushed (git batch of 1) ${pushed} gate 1m`])
      }),
    ),
  )

  it.live('a restart between the push and the ledger write records the pushed gate once, and a second restart records nothing', () =>
    live(
      Effect.gen(function* () {
        const { path, root, queue, gates, git, origin, lander, lane, scenario, events, ledger, spawner, fs } = yield* fixture
        yield* scenario('green')
        yield* ledger.append(2, 'l-b', 'running', 'batch of 1 on host-a (lane 1) mode=selected')
        // What the dead consumer did: it started the gate, the gate ended, its commit was pushed; then the consumer died.
        const token = `100-${consumer}-1-2`
        const base = LaneGate.attachBase(gates, token)
        yield* fs.writeFileString(path.join(queue, 'push.lane1.lock'), `${token}\thost-a\tl-b \t100\t9999\n`)
        const bash = (script: string) =>
          Effect.scoped(
            Effect.flatMap(
              spawner.spawn(ChildProcess.make('bash', ['-c', script], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })),
              handle => handle.exitCode,
            ),
          )
        assert.strictEqual(yield* bash(LaneGate.launch(base, `LANDQ_TOKEN=${token} bash '${path.join(root, 'land-git.sh')}' l-b`)), 0)
        assert.strictEqual(yield* bash(LaneGate.watch(base)), 0)
        yield* git(lander, ['push', '-q', 'origin', '_lander:main'])
        const pushed = yield* git(origin, ['rev-parse', 'main'])
        const fresh = yield* lane()
        assert.strictEqual(yield* fresh.probe(token), 'ended')
        yield* fresh.land('selected', [{ seq: 2, branch: 'l-b' }], Option.some({ token, startedAt: 100 }))
        const once = ['running batch of 1 on host-a (lane 1) mode=selected', `pushed (git batch of 1) ${pushed} gate 1m`]
        assert.deepStrictEqual(yield* events(2), once)
        assert.strictEqual(yield* git(origin, ['rev-parse', 'main']), pushed)
        // Restarted again before its files were cleared: the lines are recorded, so nothing is recorded twice.
        yield* fs.writeFileString(path.join(queue, 'push.lane1.lock'), `${token}\thost-a\tl-b \t100\t9999\n`)
        yield* (yield* lane()).land('selected', [{ seq: 2, branch: 'l-b' }], Option.some({ token, startedAt: 100 }))
        assert.deepStrictEqual(yield* events(2), once)
      }),
    ),
  )
})
