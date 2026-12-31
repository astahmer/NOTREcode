import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Array, Clock, Deferred, Duration, Effect, Fiber, FileSystem, Option, Path, Schedule, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { vi } from 'vitest'
import { LaneGate, makeLandingLane } from '../src/landing-lane.ts'
import { heldIn, makeLandingLedger } from '../src/landing-ledger.ts'
import { makeLandingPush } from '../src/landing-push.ts'
import { makeLandingVerdicts } from '../src/landing-verdicts.ts'
import { gitRunner, readyRepositories } from './ready-repositories.ts'

/**
 * One batch on one lane (integration-queue-step2 S6b) against a scratch origin and a lander that runs here: its gate is
 * a scripted stand-in for land-git.sh. Every remote script the lane would send is recorded, never run, so nothing here
 * can end a real gate on this machine; only the read-only step listing runs, against the scratch gates folder.
 */
const consumer = '4242'
const limits = { budget: 600, pollSeconds: 30, graceSeconds: 60, verdictSeconds: 0, repairSeconds: 600, tickMillis: 20 }

/**
 * Each case runs its gate as a real detached process, because what it proves is about processes: a launch, a drop, a stop,
 * a restart. What the lane decides from a gate's output and its time is in `fleet-lane-decisions.test.ts`, with the gate
 * as a program and no waiting. These wait far more than they compute, so ten run side by side instead of Vitest's five.
 */
vi.setConfig({ testTimeout: 30_000, maxConcurrency: 10 })

const copyRepositories = readyRepositories()

/** Every live process of this machine: its group and its command line. */
const processTable = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const out = yield* spawner.string(ChildProcess.make('ps', ['-ax', '-ww', '-o', 'pgid=,stat=,command='], { stdin: 'ignore' }))

  return out.split('\n').flatMap(line => {
    const [, group, state = '', command = ''] = /^\s*(\d+)\s+(\S+)\s+(.*)$/u.exec(line) ?? []

    return group === undefined || state.startsWith('Z') ? [] : [{ group: Number(group), command }]
  })
})

const groupsNaming = (root: string) => Effect.map(processTable, rows => new Set(rows.filter(row => row.command.includes(root)).map(row => row.group)))

/**
 * Stops every process a case started. A gate is detached on purpose (it outlives its consumer) and the stand-in ssh
 * gives its command a group of its own, so closing the case's scope reaches neither: a case that timed out used to
 * leave them running. Each names the case's own folder; what it started without that name (`sleep 30`) shares its group.
 */
const stopProcesses = (root: string) =>
  Effect.gen(function* () {
    const groups = new Set<number>()
    yield* Effect.gen(function* () {
      const rows = yield* processTable
      for (const row of rows) if (row.command.includes(root)) groups.add(row.group)
      const left = new Set(rows.filter(row => groups.has(row.group)).map(row => row.group))
      yield* Effect.forEach(left, group => Effect.ignore(Effect.try(() => process.kill(-group, 'SIGKILL'))))

      return left.size
    }).pipe(Effect.repeat({ until: left => left === 0, times: 10, schedule: Schedule.spaced('25 millis') }))
  }).pipe(Effect.ignore)

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-lane-' })
  // Forked landings use `forkScoped`: they end before this runs, so none starts a process after it.
  yield* Effect.addFinalizer(() => stopProcesses(root))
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
  // The stand-in gate commits one line and says so: at once, or, when <root>/scenario says `held`, once <root>/release exists.
  const script = path.join(root, 'land-git.sh')
  yield* fs.writeFileString(
    script,
    [
      '#!/usr/bin/env bash',
      `export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t; cd '${lander}'`,
      `case $(cat '${root}/scenario') in`,
      `  held) : >'${root}/started'; while [ ! -f '${root}/release' ] && [ -d '${root}' ]; do sleep 0.1; done ;;`,
      'esac',
      `echo "$LAND_HANDBACK $LAND_HANDBACK_ABOVE" >'${root}'/handback-$1`,
      'git checkout -qB _lander main && date +%s%N >"f-$1" && git add -A && git commit -qm "$1" && sha=$(git rev-parse HEAD)',
      'echo "LANDED $LANDQ_TOKEN $sha"; echo \'GATE_RECORD {"v":1,"verdict":"READY"}\'; echo "VERDICT agent-imp-$1 READY (git batch of 1) $sha gate 1m"',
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
  /** `remote`: reached through the stand-in ssh instead of run here. */
  const lane = (remote = false, handBack?: Parameters<typeof makeLandingLane>[0]['handBack']) =>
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
        held: heldIn(ledger),
        pullRequest: () => Effect.succeed(Option.none()),
      })

      return yield* makeLandingLane({
        directory: queue,
        ledger,
        pusher,
        verdicts: makeLandingVerdicts({ ledger, guard: Option.none(), main: '', spare: false }),
        lane: 1,
        host: { name: 'host-a', config: '/l/lander.conf', command: `bash ${script}`, ssh: 'host-a', local: !remote },
        ssh,
        limits,
        handBack,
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
        spareFailed: Option.none(),
        deleteLanded: Option.none(),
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
    assert.isFalse(command.includes('LAND_REFILL'))
    assert.isTrue(LaneGate.command({ token: 't1', host, mode: 'selected', branches: ['l-a'], refill: true }).includes(' LAND_REFILL=on '))
    assert.notInclude(command, 'LANDQ_BASE')
    assert.include(LaneGate.command({ token: 't1', host, mode: 'alone', branches: ['l-a'], base: 'develop' }), 'LANDER_CONFIG=/c LANDQ_BASE=develop ')
    // A split batch, then a lone gate of each lander script: three budgets started; a project's own text starts none.
    assert.strictEqual(LaneGate.finishedGates('BATCH_FAILED gate=checks x\nGATE_DONE abc rc=0 gate 1m02s\nGATE_RECORD {}\n| GATE_DONE no\n'), 3)
    assert.isFalse(command.includes('LAND_HANDBACK'))
    const slow = LaneGate.command({ token: 't1', host, mode: 'selected', branches: ['l-a'], handBack: { to: 'm1', above: 300 } })
    assert.isTrue(slow.includes(' LAND_HANDBACK=m1 LAND_HANDBACK_ABOVE=300 '))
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

  for (const { name, remote } of [
    { name: 'on this host', remote: false },
    { name: 'through ssh', remote: true },
  ])
    it.live(`a case cut off while its gate runs ${name} leaves no process behind`, () =>
      live(
        Effect.gen(function* () {
          const path = yield* Path.Path
          const ready = yield* Deferred.make<string>()
          // What Vitest does to a case past its time limit: it interrupts it, and the case's scope closes.
          const running = yield* Effect.gen(function* () {
            const { root, lane, scenario } = yield* fixture
            yield* scenario('held')
            yield* Deferred.succeed(ready, root)
            yield* (yield* lane(remote)).land('selected', [{ seq: 1, branch: 'l-a' }])
          }).pipe(Effect.scoped, Effect.forkScoped)
          const root = yield* Deferred.await(ready)
          yield* Effect.addFinalizer(() => stopProcesses(root))
          assert.isTrue(yield* appears(path.join(root, 'started'), 15), 'the gate never started')
          const groups = yield* groupsNaming(root)
          assert.isAbove(groups.size, 0, 'the gate is not in the process table')
          yield* Fiber.interrupt(running)
          assert.deepStrictEqual(
            (yield* processTable).filter(row => groups.has(row.group) || row.command.includes(root)),
            [],
          )
        }),
      ),
    )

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

  it.live('a gate hears which faster lander is up, but not for a line that was handed back before', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, lane, scenario, ledger } = yield* fixture
        yield* scenario('green')
        const landing = yield* lane(false, Effect.succeed(Option.some({ to: 'm1', above: 300 })))
        const told = (seq: number, branch: string) =>
          Effect.gen(function* () {
            if (branch === 'l-back') yield* ledger.append(seq, branch, 'queued', 'handed back: m1 runs it sooner')
            yield* landing.land('alone', [{ seq, branch }])

            return (yield* fs.readFileString(path.join(root, `handback-${branch}`))).trim()
          })
        assert.strictEqual(yield* told(1, 'l-new'), 'm1 300')
        assert.strictEqual(yield* told(2, 'l-back'), '')
      }),
    ),
  )

  it.live('a launch whose ssh dropped after the gate started follows the gate the lander runs, and pushes it', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, git, origin, lane, scenario, events } = yield* fixture
        yield* scenario('green')
        yield* fs.writeFileString(path.join(root, 'drop-after'), '')
        const trailer = yield* (yield* lane(true)).land('selected', [{ seq: 2, branch: 'l-b' }])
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
        const trailer = yield* (yield* lane(true)).land('selected', [{ seq: 2, branch: 'l-b' }])
        assert.isTrue(Option.isNone(trailer))
        assert.deepStrictEqual(yield* events(2), ['host-failed lander host-a answered nothing (ssh 255)', 'queued requeued after a machine failure'])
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
        const remote = yield* lane(true)
        assert.isTrue(Option.isNone(yield* remote.land('selected', [{ seq: 2, branch: 'l-b' }])))
        assert.deepStrictEqual(yield* events(2), ['host-failed lander host-a answered nothing (ssh 255)', 'queued requeued after a machine failure'])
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
          let land = Effect.forkScoped((yield* lane(true)).land('selected', [{ seq: 2, branch: 'l-b' }]))
          let running = yield* land
          assert.isTrue(yield* appears(path.join(root, 'started'), 15), 'the gate never started')
          if (reattach) {
            // The consumer restarts; the fresh one re-attaches to the gate while the lander no longer answers.
            const [token = '', , , at = ''] = (yield* fs.readFileString(path.join(queue, 'push.lane1.lock'))).split('\t')
            yield* Fiber.interrupt(running)
            yield* cut({ root, fs, path })
            land = Effect.forkScoped((yield* lane(true)).land('selected', [{ seq: 2, branch: 'l-b' }], Option.some({ token, startedAt: Number(at) })))
            running = yield* land
          } else yield* cut({ root, fs, path })
          assert.isTrue(Option.isNone(yield* Fiber.join(running)))
          assert.deepStrictEqual((yield* events(2)).slice(-2), [
            'host-failed lander host-a answered nothing (ssh 255)',
            'queued requeued after a machine failure',
          ])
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
          yield* (yield* lane(true)).land('selected', [{ seq: 3, branch: 'l-c' }])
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
        // First a `nohup` that dies at once, then an output nobody ever reads, so the gate can never start. A killed process
        // stays in `ps` until the kernel has ended it, so the case looks until it is gone: one that was never killed stays.
        const script = `b=${base}; mkdir -p "$(dirname "$b")" "$1/bin"; printf '#!/bin/sh\\nexit 1\\n' >"$1/bin/nohup"; chmod +x "$1/bin/nohup"
          PATH="$1/bin:$PATH" bash -c "$2"; echo "died $?"; [ -e "$b.pid" ] && echo "left a pid"
          rm -f "$b.out"; mkfifo "$b.out"; bash -c "$2"; echo "held $?"; [ -e "$b.pid" ] && echo "left a pid"
          n=0; while ps -ax -ww -o command= | grep -F 'dead-attach/1797887482-777-1-5' | grep -qE '^(nohup )?bash -c (set -m|echo)'; do
            n=$((n+1)); [ $n -ge 60 ] && echo "left a process" && break; sleep 0.05; done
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
          'queued requeued after a machine failure',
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

  it.live('a consumer that restarted mid-gate re-attaches to the gate it started, then pushes and records it once', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, queue, git, origin, lane, scenario, events, ledger } = yield* fixture
        yield* scenario('held')
        yield* ledger.append(1, 'l-a', 'running', 'batch of 1 on host-a (lane 1) mode=selected')
        const first = yield* Effect.forkScoped((yield* lane()).land('selected', [{ seq: 1, branch: 'l-a' }]))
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
})
