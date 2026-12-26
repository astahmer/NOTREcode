import { assert, describe, it } from '@effect/vitest'
import { Array, Deferred, Effect, Fiber, Option } from 'effect'
import { LaneGate } from '../src/landing-lane.ts'
import { LandingQueueFiles } from '../src/landing-fleet.ts'
import { LedgerFormat } from '../src/landing-ledger.ts'
import { makeNextPush } from '../src/next-push.ts'
import { type ProgramGate } from './program-gates.ts'
import { consumer, elapsed, fixture, type Fixture, forever, lateLine, limits, live, redLog, refusedRed, scripts, verdict } from './lane-fixture.ts'

/**
 * What one lane decides about its batch (integration-queue-step2 S6b): the budget, the grace, the verdict wait, the reds
 * at the budget, the split, the push and the ledger's rows. The gate is a program of this process (`programGates`) and
 * time passes only while the lane waits (`IdleTime`), so the limits are the size production uses. The files, git and the
 * lander's read-only step scripts are real; `fleet-lane.test.ts` has the gate's own processes, ssh and re-attaching.
 */
describe('fleet lane decisions', () => {
  for (const batch of [
    { name: 'one of two lines left out by a peer conflict', peer: true, branches: ['l-a', 'l-b'], kept: ['l-b'] },
    { name: 'every line but one left out by a peer conflict', peer: true, branches: ['l-a', 'l-b', 'l-c'], kept: ['l-b', 'l-c'] },
    { name: 'no conflict', peer: false, branches: ['l-a', 'l-b'], kept: [] },
  ])
    it.live(`a pushed batch deletes only the branches its push carried: ${batch.name}`, () =>
      live(
        Effect.gen(function* () {
          const t = yield* fixture
          const { fs, path, root, lander, lane, events } = t
          yield* t.repositories
          yield* t.gate(gate =>
            Effect.gen(function* () {
              const [first = '', ...rest] = gate.branches
              if (batch.peer) {
                const sha = yield* t.commit('main', first)
                yield* Effect.forEach(rest, branch => gate.print(`VERDICT agent-imp-${branch} PEER_CONFLICT f.txt (with ${first})`))
                yield* verdict.ready(gate, first, sha)

                return 0
              }
              let parent = 'main'
              // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each commit stands on the one before
              for (const branch of gate.branches) {
                parent = yield* t.commit(parent, branch)
                yield* verdict.ready(gate, branch, parent, { batch: gate.branches.length })
              }

              return 0
            }),
          )
          // The hook only says what it was asked, and where: `delete-landed.system.test.ts` has what it does with that.
          const script = path.join(root, 'delete-landed.sh')
          yield* fs.writeFileString(script, 'echo "asked: $* in $(basename "$PWD") jj=$DELETE_LANDED_JJ_REPO"\n')
          const log = path.join(root, 'delete-landed.log')
          yield* (yield* lane({
            deleteLanded: { script, repo: lander, base: 'main', log, jjRepo: '/l/jj', replaced: 'preview', localNames: 'preview', untouched: [] },
          })).land(
            'selected',
            batch.branches.map((branch, index) => ({ seq: 9 + index, branch })),
          )

          for (const [index, branch] of batch.branches.entries())
            assert.match(
              (yield* events(9 + index)).at(-1) ?? '',
              batch.kept.includes(branch) ? /^queued requeued after a conflict with its batch peer/u : /^pushed /u,
            )
          const pushed = batch.branches.filter(branch => !batch.kept.includes(branch))
          assert.deepStrictEqual((yield* fs.readFileString(log)).match(/asked: .*/gu), [`asked: origin ${pushed.join(' ')} in lander jj=/l/jj`])
        }),
      ),
    )

  // Planted fault: record after the hook, and the hook never sees `pushed` (it gives up and the assertion fails).
  it.live(
    'a pushed line reads `pushed` while its branches are still being deleted',
    () =>
      live(
        Effect.gen(function* () {
          const t = yield* fixture
          const { fs, path, root, queue, lander, lane } = t
          yield* t.repositories
          yield* t.gate(scripts.green(t))
          // Stands in for the hook: it ends once the ledger says `pushed`, or after 10 s.
          const script = path.join(root, 'delete-landed.sh')
          const seen = path.join(root, 'seen')
          yield* fs.writeFileString(
            script,
            `for _ in $(seq 1 100); do grep -q '\tpushed\t' '${path.join(queue, 'ledger.tsv')}' && { : >'${seen}'; break; }; sleep 0.1; done\n`,
          )
          const log = path.join(root, 'delete-landed.log')
          yield* (yield* lane({
            deleteLanded: { script, repo: lander, base: 'main', log, jjRepo: '', replaced: 'preview', localNames: 'preview', untouched: [] },
          })).land('selected', [{ seq: 9, branch: 'l-a' }])
          // A hook that said nothing leaves no log.
          assert.isTrue(yield* fs.exists(seen), yield* fs.readFileString(log).pipe(Effect.orElseSucceed(() => 'the hook wrote no log')))
        }),
      ),
    // The hook's own 10 s are over before the case ends, so a red says what failed instead of a timeout.
    20_000,
  )

  // Planted fault: run the hook to its end inside the lane, and the landing never comes back: the case ends at its limit.
  it.live(
    'a landing ends while the clean-up of its branches still runs',
    () =>
      live(
        Effect.gen(function* () {
          const t = yield* fixture
          const { fs, path, root, lander, lane, events } = t
          yield* t.repositories
          yield* t.gate(scripts.green(t))
          const script = path.join(root, 'delete-landed.sh')
          const go = path.join(root, 'go')
          const log = path.join(root, 'delete-landed.log')
          // It runs until this test writes `go`, and ends with the folder, should the test die first.
          yield* fs.writeFileString(script, `until [ -e '${go}' ] || [ ! -d '${root}' ]; do sleep 0.05; done; echo "asked: $*"\n`)
          yield* (yield* lane({
            hookBeside: true,
            deleteLanded: { script, repo: lander, base: 'main', log, jjRepo: '', replaced: 'preview', localNames: 'preview', untouched: [] },
          })).land('selected', [{ seq: 9, branch: 'l-a' }])
          assert.match((yield* events(9)).at(-1) ?? '', /^pushed /u)
          const early = yield* fs.readFileString(log).pipe(Effect.orElseSucceed(() => ''))
          assert.notInclude(early, 'asked:', 'the clean-up ended before this test let it')
          yield* fs.writeFileString(go, '')
          // A program that waits, not a sleep: this fixture's clock skips every sleep and stands still for a program.
          yield* t.runToEnd(['-c', `until grep -q asked: '${log}' 2>/dev/null || [ ! -d '${root}' ]; do sleep 0.05; done`])
          assert.include(yield* fs.readFileString(log), 'asked: origin l-a')
        }),
      ),
    // Four programs one after the other, beside a landing gate.
    20_000,
  )

  it.live('a gate that pushed nothing still has the branches of withdrawn lines cleared, and never those of a line queued again', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, lane, gate, ledger } = yield* fixture
        yield* gate(() => Effect.succeed(255))
        const script = path.join(root, 'delete-landed.sh')
        yield* fs.writeFileString(script, 'echo "asked: $* open=$DELETE_LANDED_KEEP withdrawn=$DELETE_LANDED_WITHDRAWN untouched=$DELETE_LANDED_UNTOUCHED"\n')
        const log = path.join(root, 'delete-landed.log')
        yield* ledger.append(3, 'l-gone', 'queued', 'by=t')
        const gone = yield* ledger.append(3, 'l-gone', 'cancelled', 'by t')
        yield* ledger.append(4, 'l-again', 'cancelled', 'by t')
        yield* ledger.append(5, 'l-again', 'queued', 'by=t')
        yield* (yield* lane({
          deleteLanded: { script, repo: root, base: 'main', log, jjRepo: '', replaced: 'delete', localNames: 'off', untouched: ['l-cutoff'] },
        })).land('selected', [{ seq: 6, branch: 'l-b' }])
        assert.deepStrictEqual((yield* fs.readFileString(log)).match(/asked: .*/gu), [
          `asked: origin open=l-again l-b withdrawn=l-gone:${String(LedgerFormat.seconds(gone.at))} untouched=l-cutoff`,
        ])
      }),
    ),
  )

  it.live('a lander that answers nothing is a host failure: probe forgotten, host down, batch requeued', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, queue, lane, gate, events } = yield* fixture
        yield* gate(() => Effect.succeed(255))
        const trailer = yield* (yield* lane()).land('selected', [{ seq: 2, branch: 'l-b' }])
        assert.isTrue(Option.isNone(trailer))
        assert.deepStrictEqual(yield* events(2), ['host-failed lander host-a answered nothing (ssh 255)', 'queued requeued after a host failure'])
        assert.isFalse(yield* fs.exists(path.join(queue, 'probe', 'host-a')))
        assert.isTrue((yield* fs.readFileString(path.join(queue, 'down', 'host-a'))).endsWith(' ssh 255\n'))
      }),
    ),
  )

  it.live('a gate killed on its lander is no red and no dead host: the lines go back, the host stays', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, queue, lane, gate, events } = yield* fixture
        yield* gate(() => Effect.succeed(137))
        yield* (yield* lane()).land('selected', [{ seq: 2, branch: 'l-b' }])
        const [failed, queued] = yield* events(2)
        assert.match(failed ?? '', /^host-failed the gate was killed on its host, most likely because memory was short there/u)
        assert.strictEqual(queued, 'queued requeued after its host was short of memory')
        assert.isFalse(yield* fs.exists(path.join(queue, 'down', 'host-a')))
      }),
    ),
  )

  it.live('a spare lander that answers nothing records its failure and requeues the line, never toward a refusal', () =>
    live(
      Effect.gen(function* () {
        const { lane, gate, events } = yield* fixture
        yield* gate(() => Effect.succeed(255))
        const failures: Array<string> = []
        const spare = yield* lane({ spareFailed: why => Effect.sync(() => void failures.push(why)) })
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
        const { fs, path, root, lane, gate, events } = yield* fixture
        yield* gate(gate => Effect.as(verdict.red(gate, 'l-c'), 0))
        yield* (yield* lane()).land('selected', [{ seq: 3, branch: 'l-c' }])
        assert.deepStrictEqual(yield* events(3), [refusedRed(3, 'l-c')])
        assert.strictEqual((yield* fs.readFileString(path.join(root, 'gates.jsonl'))).trim(), '{"v":1,"verdict":"NOT_PUSHED"}')
      }),
    ),
  )

  it.live('past its budget the gate is told to land what it has, ended after the grace, names the step it ran out of time at, and refuses a lone line', () =>
    live(
      Effect.gen(function* () {
        const { lane, gate, step, events, sent, running } = yield* fixture
        yield* gate(gate => Effect.andThen(Effect.andThen(step('typecheck', 0), step('tests')), forever(gate)))
        const took = yield* elapsed((yield* lane()).land('selected', [{ seq: 4, branch: 'l-d' }]))
        const [failed = '', refused = ''] = yield* events(4)
        assert.match(failed, /^host-failed gate over its 600 s budget, ran out of time at step tests \d+s, after landing what it had$/u)
        assert.isTrue(refused.startsWith(`refused ${lateLine}`), refused)
        assert.isTrue(sent.some(remote => remote.endsWith("/landq.deadline'")))
        assert.isTrue(sent.some(remote => remote.includes('/tmp/land-git.lock/pid')))
        assert.strictEqual(yield* running, 0, 'the gate past its budget still runs')
        assert.isAtLeast(took, limits.budget + limits.graceSeconds)
        assert.isBelow(took, limits.budget + limits.graceSeconds + 3 * limits.pollSeconds)
      }),
    ),
  )

  it.live('past its budget and grace a gate whose steps have all ended gets the verdict wait, and its late verdict is pushed', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        yield* t.repositories
        yield* t.gate(gate =>
          Effect.gen(function* () {
            yield* t.step('typecheck', 0)
            yield* t.step('tests', 0)
            yield* gate.wait(limits.budget + limits.graceSeconds + 120)

            return yield* scripts.green(t)(gate)
          }),
        )
        yield* (yield* t.lane()).land('selected', [{ seq: 15, branch: 'l-o' }])
        const pushed = yield* t.main
        assert.deepStrictEqual(yield* t.events(15), [`pushed (git batch of 1) ${pushed} gate 1m`])
      }),
    ),
  )

  it.live('past its budget and grace a gate whose step state reads empty gets no verdict wait: an empty read is never "ended"', () =>
    live(
      Effect.gen(function* () {
        const { lane, gate, events } = yield* fixture
        yield* gate(forever)
        const took = yield* elapsed((yield* lane()).land('selected', [{ seq: 16, branch: 'l-p' }]))
        assert.isBelow(took, limits.budget + limits.graceSeconds + limits.verdictSeconds)
        const [failed = ''] = yield* events(16)
        assert.strictEqual(failed, 'host-failed gate over its 600 s budget, with no step state read from the lander, after landing what it had')
      }),
    ),
  )

  it.live('a gate whose steps have all ended but that never prints a verdict is still killed once the verdict wait runs out', () =>
    live(
      Effect.gen(function* () {
        const { lane, gate, step, events } = yield* fixture
        yield* gate(gate => Effect.andThen(step('tests', 0), forever(gate)))
        const took = yield* elapsed((yield* lane()).land('selected', [{ seq: 17, branch: 'l-q' }]))
        assert.isAtLeast(took, limits.budget + limits.graceSeconds + limits.verdictSeconds)
        assert.isBelow(took, limits.budget + limits.graceSeconds + limits.verdictSeconds + 3 * limits.pollSeconds)
        const [failed = ''] = yield* events(17)
        assert.strictEqual(failed, 'host-failed gate over its 600 s budget, after every step ended, no verdict 180 s later, after landing what it had')
      }),
    ),
  )

  describe('a gate that repairs generated files past its budget', () => {
    const at = limits.budget - 60
    const say = (gate: ProgramGate, text: string) => gate.print(`DERIVED_REPAIR ${text}`)

    // 2026-12-24, seq 3723: every step had ended, the repair writes no step file, and the gate was stopped 158 s into its checks.
    it.live('is left to finish it, and its verdict is pushed', () =>
      live(
        Effect.gen(function* () {
          const t = yield* fixture
          yield* t.repositories
          yield* t.gate(gate =>
            Effect.gen(function* () {
              yield* t.step('typecheck', 0)
              yield* t.step('tests', 0)
              yield* gate.wait(at)
              yield* say(gate, 'started 1000 (generated files)')
              // Its checks after the repair start a step again.
              yield* gate.wait(200)
              yield* t.step('lint')
              yield* gate.wait(300)
              yield* t.step('lint', 0)
              yield* say(gate, 'ended 1000 1500 (generated files, 500s)')
              yield* gate.wait(limits.graceSeconds + 60)

              return yield* scripts.green(t)(gate)
            }),
          )
          yield* (yield* t.lane()).land('selected', [{ seq: 23, branch: 'l-r' }])
          assert.deepStrictEqual(yield* t.events(23), [`pushed (git batch of 1) ${yield* t.main} gate 1m`])
        }),
      ),
    )

    it.live('is stopped once the repair is over its own limit, and the reason names the repair', () =>
      live(
        Effect.gen(function* () {
          const { lane, gate, step, events, running } = yield* fixture
          yield* gate(gate =>
            Effect.gen(function* () {
              yield* step('tests', 0)
              yield* gate.wait(at)
              yield* say(gate, 'started 1000 (generated files)')

              return yield* forever(gate)
            }),
          )
          const took = yield* elapsed((yield* lane()).land('selected', [{ seq: 24, branch: 'l-s' }]))
          const [failed = ''] = yield* events(24)
          assert.match(failed, /^host-failed gate over its 600 s budget, ran out of time at step repair of generated files 6\d\ds, after landing what it had$/u)
          assert.strictEqual(yield* running, 0)
          assert.isAtLeast(took, at + limits.repairSeconds)
          assert.isBelow(took, at + limits.repairSeconds + 3 * limits.pollSeconds)
        }),
      ),
    )
  })

  describe('the logs of a gate stopped over its budget', () => {
    it.live('are copied before the stop: the next gate empties its folder', () =>
      live(
        Effect.gen(function* () {
          const { fs, path, root, gates, gateLogs, lane, gate, step } = yield* fixture
          yield* gate(gate =>
            Effect.gen(function* () {
              yield* step('tests', 1, redLog)
              yield* fs.makeDirectory(path.join(gates, 'shards'))
              yield* fs.writeFileString(path.join(gates, 'shards', 'one.log'), 'shard\n')

              return yield* forever(gate)
            }).pipe(Effect.onInterrupt(() => Effect.ignore(fs.remove(gates, { recursive: true })))),
          )
          yield* (yield* lane()).land('selected', [
            { seq: 25, branch: 'fix/l-t' },
            { seq: 26, branch: 'l-u' },
          ])
          assert.isFalse(yield* fs.exists(gates), 'the gate was stopped')
          const [name = ''] = yield* fs.readDirectory(gateLogs)
          assert.match(name, /^\d{8}-\d{6}-fix-l-t-host$/u)
          const kept = (file: string) => fs.readFileString(path.join(gateLogs, name, file))
          assert.strictEqual(yield* kept('tests.log'), redLog)
          assert.strictEqual(yield* kept('shards/one.log'), 'shard\n')
          assert.strictEqual(yield* kept('members'), 'fix/l-t\nl-u\n')
          assert.include(
            yield* fs.readFileString(path.join(root, 'land-queue.log')),
            `=== lane 1: the logs of the gate stopped on host-a are in ${path.join(gateLogs, name)}\n`,
          )
        }),
      ),
    )

    for (const { name, block, options, said } of [
      { name: 'cannot be copied', block: true, options: {}, said: 'were not copied' },
      {
        name: 'are not copied in time',
        block: false,
        options: { unanswered: '-host' },
        said: `were not copied within ${String(LaneGate.keepLogsAnswerSeconds)} s`,
      },
    ])
      it.live(`do not hold the stop when they ${name}`, () =>
        live(
          Effect.gen(function* () {
            const { fs, path, root, gateLogs, lane, gate, step, events, running, sent } = yield* fixture
            if (block) yield* fs.writeFileString(gateLogs, 'a file where the folder belongs\n')
            yield* gate(gate => Effect.andThen(step('tests'), forever(gate)))
            const took = yield* elapsed((yield* lane(options)).land('selected', [{ seq: 27, branch: 'l-v' }]))
            assert.include(yield* fs.readFileString(path.join(root, 'land-queue.log')), `WARNING lane 1: the logs of the gate stopped on host-a ${said}\n`)
            assert.strictEqual(yield* running, 0, 'the gate still runs')
            assert.isTrue(sent.some(remote => remote.includes('/tmp/land-git.lock/pid')))
            assert.match((yield* events(27))[0] ?? '', /ran out of time at step tests/u)
            assert.isBelow(took, limits.budget + limits.graceSeconds + 3 * limits.pollSeconds + LaneGate.keepLogsAnswerSeconds)
          }),
        ),
      )
  })

  it.live('a batch that fails after its deadline splits: its bisection gates get a fresh budget instead of the kill', () =>
    live(
      Effect.gen(function* () {
        const { lane, gate, events, sent } = yield* fixture
        yield* gate(gate =>
          Effect.gen(function* () {
            // Two looks past the budget: a kill that skipped the grace would come first.
            yield* gate.wait(limits.budget + limits.graceSeconds + 10)
            yield* verdict.split(gate)
            yield* Effect.forEach(gate.branches, branch => Effect.andThen(gate.wait(400), verdict.red(gate, branch)))

            return 0
          }),
        )
        yield* (yield* lane()).land('selected', [
          { seq: 18, branch: 'l-r' },
          { seq: 19, branch: 'l-s' },
        ])
        assert.isTrue(
          sent.some(remote => remote.endsWith("/landq.deadline'")),
          'the batch failed before its deadline',
        )
        assert.deepStrictEqual(yield* events(18), [refusedRed(18, 'l-r')])
        assert.deepStrictEqual(yield* events(19), [refusedRed(19, 'l-s')])
      }),
    ),
  )

  it.live('a batch that splits gives each bisection gate its own budget instead of killing the gates after the first', () =>
    live(
      Effect.gen(function* () {
        const { lane, gate, events, sent } = yield* fixture
        yield* gate(gate =>
          Effect.gen(function* () {
            yield* verdict.split(gate)
            yield* gate.wait(400)
            yield* Effect.forEach(gate.branches, branch => Effect.andThen(verdict.red(gate, branch), gate.wait(400)))

            return 0
          }),
        )
        yield* (yield* lane()).land('selected', [
          { seq: 11, branch: 'l-k' },
          { seq: 12, branch: 'l-l' },
        ])
        assert.deepStrictEqual(sent, [], 'a gate inside its own budget was given a deadline')
        assert.deepStrictEqual(yield* events(11), [refusedRed(11, 'l-k')])
        assert.deepStrictEqual(yield* events(12), [refusedRed(12, 'l-l')])
      }),
    ),
  )

  /** What the lander's `redSteps` script answers for `redLog`; the case with a rerun still going holds this text to the script's. */
  const redAnswer = (input: { readonly main?: string; readonly rerun?: string; readonly known?: ReadonlyArray<string> }) =>
    [
      `@@landq-reds main ${input.main ?? ''}`,
      `@@landq-reds run ${input.rerun ?? 'no'}`,
      ...(input.known === undefined ? [''] : ['@@landq-reds known', knownReds(input.known)]),
      '@@landq-reds step system',
      ...redLog.split('\n').filter(line => /^ FAIL |Failed Tests| Test Files /u.test(line)),
    ].join('\n')
  /** The answer of that script: the copy of the gate's logs is asked after it. */
  const redsAnswered = (answers: ReadonlyArray<string>) => answers.findLast(answer => answer.startsWith('@@landq-reds main'))
  const knownReds = (rows: ReadonlyArray<string>) => `${['main abc 2026-12-18 05:00:00', ...rows].join('\n')}\n`
  const refusedFor = (red: string, against: string) =>
    `red before its 600 s budget ran out: system ${red} (${red.includes('a.system') ? '+1 more, ' : ''}gate-logs/system.log on host-a; ${against})`

  it.live('past its budget a lone line whose system or tests step already went red is refused naming the red test, not a host failure', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        yield* t.gate(scripts.redSlow(t))
        yield* (yield* t.lane()).land('selected', [{ seq: 6, branch: 'l-f' }])
        assert.deepStrictEqual(yield* t.events(6), [`refused ${refusedFor('p/a.system.test.ts > a > b', 'not checked against main')}`])
        assert.strictEqual(redsAnswered(t.answers), redAnswer({}).trim())
      }),
    ),
  )

  it.live('past its budget a rerun on main still going is named, and its result is left to the known reds', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const known = ['red p/a.system.test.ts > a > b']
        yield* t.gate(scripts.redSlow(t))
        yield* t.fs.writeFileString(t.path.join(t.gates, 'main.sha'), 'abc\n')
        yield* t.fs.writeFileString(t.path.join(t.gates, 'main-rerun.pid'), `${String(process.pid)}\n`)
        yield* t.fs.writeFileString(t.path.join(t.root, 'known-reds.txt'), knownReds(known))
        yield* (yield* t.lane()).land('selected', [{ seq: 6, branch: 'l-f' }])
        const against = 'main rerun still running, its result goes to known reds'
        assert.deepStrictEqual(yield* t.events(6), [`refused ${refusedFor('p/c.system.test.ts > c', against)}`])
        assert.strictEqual(redsAnswered(t.answers), redAnswer({ main: 'abc', rerun: 'running', known }).trim())
      }),
    ),
  )

  // 2026-12-24 (seq 3574): two reds of the floor waited for their rerun alone when the queue stopped the gate, and the
  // refusal named none.
  it.live('past its budget a step still running names its reds as not cleared, less those a rerun found green or main has', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        yield* t.gate(gate =>
          Effect.gen(function* () {
            const write = (name: string, text: string) => t.fs.writeFileString(t.path.join(t.gates, name), text)
            yield* write('tests.cmd', '')
            yield* write(
              'floor.log',
              [
                '⎯⎯⎯ Failed Tests 3 ⎯⎯⎯',
                ' FAIL  |unit| p/a.test.ts > a',
                ' FAIL  |unit| p/flaky.test.ts > f',
                ' FAIL  |unit| p/known.test.ts > k',
                ' Test Files  3 failed (3)',
                '',
              ].join('\n'),
            )
            yield* write('floor.flaky', 'p/flaky.test.ts > f\n')
            yield* t.fs.makeDirectory(t.path.join(t.gates, 'shards'))
            yield* write('shards/m1.log.batch', ' ❯ |unit| p/shard.test.ts (2 tests | 1 failed) 9ms\n   × cut before its summary 4ms\n')

            return yield* forever(gate)
          }),
        )
        yield* t.fs.writeFileString(t.path.join(t.root, 'known-reds.txt'), knownReds(['red p/known.test.ts > k']))
        yield* (yield* t.lane()).land('selected', [{ seq: 6, branch: 'l-f' }])
        const [failed = '', refused = ''] = yield* t.events(6)
        const named = '; red, not cleared: tests 2: p/a.test.ts > a, p/shard.test.ts > cut before its summary'
        assert.match(failed, /^host-failed gate over its 600 s budget, ran out of time at step tests /u)
        assert.include(failed, named)
        assert.include(refused, named)
      }),
    ),
  )

  // 2026-12-25 (seq 3896), lines of that gate's logs: the deadline stopped its system step inside a file that runs vitest in
  // projects it makes up, and the line was refused as red for those projects' own reds.
  it.live('past its budget a step the deadline stopped is out of time: reds of made-up projects are not its own, and files with no result are named', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const tree = t.path.join(t.root, 'wt')
        const ended = ['apps/web/test/chat-refs.system.test.ts', 'apps/tui/test/screen-setup.test.ts', 'plugins/backlog/test/start-once.test.ts']
        const left = ['tooling/cache/test/run-unit.system.test.ts', 'plugins/threads/test/written-by-people.test.ts']
        yield* Effect.forEach([...ended, ...left], file =>
          Effect.andThen(t.fs.makeDirectory(t.path.dirname(t.path.join(tree, file)), { recursive: true }), t.fs.writeFileString(t.path.join(tree, file), '')),
        )
        const env = t.path.join(t.queue, 'probe', 'host-a.env')
        yield* t.fs.writeFileString(env, `${yield* t.fs.readFileString(env)}LANDER_WT=${tree}\n`)
        yield* t.gate(gate =>
          Effect.gen(function* () {
            const write = (name: string, lines: ReadonlyArray<string>) => t.fs.writeFileString(t.path.join(t.gates, name), `${lines.join('\n')}\n`)
            yield* write('system.untested', ['300'])
            yield* write('system.files', [ended[0] ?? '', left[0] ?? ''])
            yield* t.step(
              'system',
              1,
              [
                ' ✓  system  apps/web/test/chat-refs.system.test.ts (1 test) 13050ms',
                ' ❯  unit  imported.test.ts (1 test | 1 failed) 5ms',
                '   × needs the patch 3ms',
                '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
                ' FAIL   unit  imported.test.ts > needs the patch',
                ' Test Files  1 failed (1)',
                ' ❯  unit  exported.test.ts (1 test | 1 failed) 4ms',
                '   × imports by name 2ms',
                '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
                ' FAIL   unit  exported.test.ts > imports by name',
                ' Test Files  1 failed (1)',
                '',
              ].join('\n'),
            )
            yield* t.step('tests')
            yield* write('floor.files', [ended[1] ?? ''])
            yield* write('extra.files', [ended[2] ?? '', left[1] ?? '', 'p/served.test.ts'])
            yield* write('cache-plan.json', [JSON.stringify({ task: 'vitest', files: 4, hits: 1, missFiles: [ended[1], ended[2], left[1]] })])
            yield* t.fs.makeDirectory(t.path.join(t.gates, 'shards'))
            yield* write('shards/m1.log', [
              ' ❯  unit  apps/tui/test/screen-setup.test.ts (1 test | 1 failed) 12292ms',
              '   ❯ the setup screen (1)',
              '     × lists the steps the installation still owes 12289ms',
            ])
            yield* write('shards/m1.log.batch', [
              ' ❯  unit  plugins/backlog/test/start-once.test.ts (6 tests | 1 failed) 2438ms',
              '   ❯ backlog.start runs one attempt per item (6)',
              '     × concurrent starts by one agent produce one attempt 1282ms',
            ])

            return yield* forever(gate)
          }),
        )
        const trailer = yield* (yield* t.lane()).land('selected', [{ seq: 6, branch: 'l-f' }])
        const [failed = '', refused = ''] = yield* t.events(6)
        const named = [
          'red, not cleared: tests 2: apps/tui/test/screen-setup.test.ts > the setup screen > lists the steps the installation still owes, plugins/backlog/test/start-once.test.ts > backlog.start runs one attempt per item > concurrent starts by one agent produce one attempt',
          'did not finish: system 1: tooling/cache/test/run-unit.system.test.ts; tests 1: plugins/threads/test/written-by-people.test.ts',
        ].join('; ')
        assert.match(failed, /^host-failed gate over its 600 s budget, ran out of time at step tests /u)
        assert.isTrue(refused.startsWith(`refused ${lateLine}`), refused)
        assert.include(failed, named)
        assert.include(refused, named)
        assert.notInclude(`${failed}${refused}`, 'ported.test.ts')
        assert.isTrue(Option.isSome(trailer), 'the gate logs its lander kept are not mirrored')
      }),
    ),
  )

  // The two cases above run the script and the lane; these hold what one answer decides. A line with no refusal here is
  // told over its budget, as the lone line of `past its budget the gate is told to land what it has` is.
  for (const { name, answer, expected } of [
    {
      name: "a red already in main's known reds is dropped, and a test main's rerun passed is named not red on main",
      answer: { main: 'abc', known: ['checked p/a.system.test.ts', 'checked p/c.system.test.ts', 'red p/a.system.test.ts > a > b'] },
      expected: refusedFor('p/c.system.test.ts > c', 'not red on main'),
    },
    {
      // 2026-12-22 (seq 2903): served-view-swap was refused as "not red on main" because a known-reds file existed; main's
      // check had never run it, and the lander's own rerun on main found it red ten seconds after the refusal.
      name: 'a test that never ran on main is not checked against main, whatever the known reds file holds',
      answer: { main: 'abc', known: ['checked *', 'checked p/x.test.ts', 'red p/a.system.test.ts > a > b'] },
      expected: refusedFor('p/c.system.test.ts > c', 'not checked against main'),
    },
    {
      name: "a test checked on another main than the gate's is not checked against main",
      answer: { main: 'def', known: ['checked p/c.system.test.ts', 'red p/a.system.test.ts > a > b'] },
      expected: refusedFor('p/c.system.test.ts > c', 'not checked against main'),
    },
    {
      name: 'a lone line whose only red the rerun on main found red too is never refused for it: the budget split takes it',
      answer: {
        main: 'abc',
        known: ['checked p/a.system.test.ts', 'checked p/c.system.test.ts', 'red p/a.system.test.ts > a > b', 'red p/c.system.test.ts > c'],
      },
      expected: undefined,
    },
    {
      name: 'a lone line whose only reds are red on main is refused for its budget, never for them',
      answer: { known: ['red p/a.system.test.ts > a > b', 'red p/c.system.test.ts > c'] },
      expected: undefined,
    },
  ])
    it(`past its budget ${name}`, () => {
      const refused = LaneGate.redAtBudget({ budget: limits.budget, host: 'host-a', reds: LaneGate.redsOf(redAnswer(answer)) })
      assert.strictEqual(Option.getOrUndefined(refused), expected)
    })

  it.live('a line withdrawn while its batch is gated is named to the lander once, and a host failure requeues only the others', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const batch = ['l-a', 'l-b', 'l-c', 'l-d'].map((branch, index) => ({ seq: index + 1, branch }))
        yield* Effect.forEach(batch, line => t.ledger.append(line.seq, line.branch, 'running', 'batch of 4 on host-a (lane 1)'))
        yield* t.gate(gate =>
          Effect.gen(function* () {
            yield* t.ledger.cancel('l-c', 'ada').pipe(Effect.orDie)
            yield* gate.wait(limits.pollSeconds * 5)
            yield* Effect.forEach(gate.branches, branch => gate.print(`VERDICT agent-imp-${branch} HOST_FAILED the disk is full`))

            return 0
          }),
        )
        yield* (yield* t.lane()).land('selected', batch)
        const told = t.sent.filter(remote => remote.includes('.withdrawn'))
        assert.strictEqual(told.length, 1, told.join('\n'))
        assert.include(told[0], 'hold l-c')
        assert.notInclude(told[0], 'l-a')
        assert.deepStrictEqual(
          (yield* t.ledger.latest).map(row => row.state),
          ['queued', 'queued', 'cancelled', 'queued'],
        )
      }),
    ),
  )

  describe('a gate whose lines are all withdrawn', () => {
    const withdrawing = (t: Fixture, words: ReadonlyArray<'hold' | 'replaced'>, then: (gate: ProgramGate) => Effect.Effect<number, unknown>) =>
      Effect.gen(function* () {
        yield* t.repositories
        const batch = words.map((_, index) => ({ seq: index + 1, branch: `l-${String(index + 1)}` }))
        yield* Effect.forEach(batch, line => t.ledger.append(line.seq, line.branch, 'running', 'on host-a (lane 1)'))
        yield* t.gate(gate =>
          Effect.gen(function* () {
            yield* t.step('tests', undefined, 'half a run\n')
            yield* Effect.forEach(batch, (line, index) => t.ledger.cancel(line.branch, 'ada', words[index]).pipe(Effect.orDie))

            return yield* then(gate)
          }),
        )

        return yield* elapsed((yield* t.lane()).land('selected', batch))
      })

    for (const count of [1, 2])
      it.live(`as hold is stopped at the next look, its logs kept and the host not blamed: ${String(count)} line(s)`, () =>
        live(
          Effect.gen(function* () {
            const t = yield* fixture
            const { fs, path } = t
            const took = yield* withdrawing(
              t,
              Array.makeBy(count, () => 'hold' as const),
              forever,
            )
            assert.isAtMost(took, 3 * limits.pollSeconds)
            assert.strictEqual(yield* t.running, 0, 'the gate still runs')
            assert.deepStrictEqual(
              (yield* t.ledger.latest).map(row => `${row.state} ${row.detail}`),
              Array.makeBy(count, () => 'cancelled withdrawn (hold) by ada while it ran (queued: its gate was stopped)'),
            )
            const [kept = ''] = yield* fs.readDirectory(t.gateLogs)
            assert.strictEqual(yield* fs.readFileString(path.join(t.gateLogs, kept, 'tests.log')), 'half a run\n')
            assert.isFalse(yield* fs.exists(path.join(t.queue, 'down', 'host-a')))
            assert.isTrue(yield* fs.exists(path.join(t.queue, 'probe', 'host-a')))
            assert.isFalse(
              t.sent.some(remote => remote.includes('/tmp/land-git.lock/pid')),
              'the lock of the lander may be of another gate',
            )
          }),
        ),
      )

    for (const { name, words, states } of [
      { name: 'its line is replaced: green, it still lands', words: ['replaced'] as const, states: ['pushed'] },
      { name: 'one line of it is still wanted', words: ['hold', 'replaced'] as const, states: ['cancelled', 'cancelled'] },
    ])
      it.live(`goes on to its end when ${name}`, () =>
        live(
          Effect.gen(function* () {
            const t = yield* fixture
            let ended = false
            yield* withdrawing(t, words, gate =>
              Effect.gen(function* () {
                yield* gate.wait(limits.pollSeconds * 5)
                ended = true
                const sha = yield* t.commit('main', 'line')
                yield* gate.print(`LANDED ${gate.token} ${sha}`)
                yield* Effect.forEach(gate.branches, branch => gate.print(`VERDICT agent-imp-${branch} READY (git batch) ${sha} gate 2m`))

                return 0
              }),
            )
            assert.isTrue(ended, 'the gate was stopped')
            assert.deepStrictEqual(
              (yield* t.ledger.latest).map(row => row.state),
              states,
            )
          }),
        ),
      )

    it.live('is never stopped once it printed a commit to push', () =>
      live(
        Effect.gen(function* () {
          const t = yield* fixture
          let ended = false
          yield* withdrawing(t, ['hold'], gate =>
            Effect.gen(function* () {
              yield* gate.print(`LANDED ${gate.token} ${yield* t.commit('main', 'line')}`)
              yield* gate.wait(limits.pollSeconds * 5)
              ended = true

              return 0
            }),
          )
          assert.isTrue(ended, 'the gate was stopped')
        }),
      ),
    )
  })

  for (const word of ['hold', 'replaced'] as const)
    it.live(`a green batch with a line withdrawn as ${word} pushes ${word === 'hold' ? 'nothing of it and requeues the others' : 'every line'}`, () =>
      live(
        Effect.gen(function* () {
          const t = yield* fixture
          yield* t.repositories
          const before = yield* t.main
          const batch = ['l-a', 'l-b'].map((branch, index) => ({ seq: index + 1, branch }))
          yield* Effect.forEach(batch, line => t.ledger.append(line.seq, line.branch, 'running', 'batch of 2 on host-a (lane 1)'))
          yield* t.gate(gate =>
            Effect.gen(function* () {
              const sha = yield* t.commit('main', 'both')
              // Too late for the lander to hear of it: only the queue's own look before the push can stop it.
              yield* t.ledger.cancel('l-b', 'ada', word).pipe(Effect.orDie)
              yield* gate.print(`LANDED ${gate.token} ${sha}`)
              yield* Effect.forEach(gate.branches, branch => gate.print(`VERDICT agent-imp-${branch} READY (git batch of 2) ${sha} gate 2m`))

              return 0
            }),
          )
          yield* (yield* t.lane()).land('selected', batch)
          const states = (yield* t.ledger.latest).map(row => row.state)
          assert.deepStrictEqual(states, word === 'hold' ? ['queued', 'cancelled'] : ['pushed', 'pushed'])
          assert.strictEqual((yield* t.main) === before, word === 'hold')
        }),
      ),
    )

  it.live('past its budget a batch with a red step still splits: the red cannot be pinned on one line', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        yield* t.gate(scripts.redSlow(t))
        yield* (yield* t.lane()).land('selected', [
          { seq: 7, branch: 'l-g' },
          { seq: 8, branch: 'l-h' },
        ])
        const [failed = ''] = yield* t.events(7)
        assert.match(failed, /^host-failed gate over its 600 s budget, /u)
      }),
    ),
  )

  it.live('a bisected batch that pushed its second half requeues the first half it could not push, never as a lander fault', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        yield* t.repositories
        yield* t.gate(gate =>
          Effect.gen(function* () {
            const [first = '', second = ''] = gate.branches
            yield* verdict.split(gate)
            yield* verdict.ready(gate, first, 'f'.repeat(40))
            yield* verdict.ready(gate, second, yield* t.commit('main', second))

            return 0
          }),
        )
        const script = t.path.join(t.root, 'delete-landed.sh')
        yield* t.fs.writeFileString(script, 'echo "asked: $* open=$DELETE_LANDED_KEEP"\n')
        const log = t.path.join(t.root, 'delete-landed.log')
        yield* (yield* t.lane({
          deleteLanded: { script, repo: t.lander, base: 'main', log, jjRepo: '', replaced: 'delete', localNames: 'off', untouched: [] },
        })).land('selected', [
          { seq: 13, branch: 'l-m' },
          { seq: 14, branch: 'l-n' },
        ])
        const [requeued = '', ...rest] = yield* t.events(13)
        assert.deepStrictEqual(rest, [], requeued)
        // git's own reason rides along, one line: `fetch-failed` alone hid why cachyos refused #2925's commit.
        assert.match(requeued, /^queued verified commit not pushed: fetch-failed \(git: [^\n]+\); re-gating$/u)
        const pushed = yield* t.main
        assert.deepStrictEqual(yield* t.events(14), [`pushed (git batch of 1) ${pushed} gate 1m`])
        const asked = (yield* t.fs.readFileString(log)).match(/asked: .*/gu)
        assert.deepStrictEqual(asked, ['asked: origin l-n open=l-m'], 'the branch of the half on main goes now, the other stays')
      }),
    ),
  )

  for (const second of ['green', 'red'])
    it.live(`a split batch's green half is on main while the other half is still gated, which ends ${second}`, () =>
      live(
        Effect.gen(function* () {
          const t = yield* fixture
          const { git, origin, events } = t
          yield* t.repositories
          const base = yield* t.main
          const early = yield* Deferred.make<void>()
          yield* t.gate(scripts.split(t, { early, hold: Effect.void, secondRed: second === 'red' }))
          yield* (yield* t.lane()).land('selected', [
            { seq: 15, branch: 'l-o' },
            { seq: 16, branch: 'l-p' },
          ])
          assert.isTrue(yield* Deferred.isDone(early), 'the green half waited for the whole batch')
          const main = yield* t.main
          const first = second === 'red' ? main : yield* git(origin, ['rev-parse', 'main^'])
          assert.strictEqual(yield* git(origin, ['rev-parse', `${first}^`]), base)
          // Recorded once, when the batch ended.
          assert.deepStrictEqual(yield* events(15), [`pushed (git batch of 1) ${first} gate 1m`])
          assert.deepStrictEqual(yield* events(16), second === 'red' ? [refusedRed(16, 'l-p')] : [`pushed (git batch of 1) ${main} gate 1m`])
        }),
      ),
    )

  it.live('a consumer that dies after it pushed a green half finds that half on main and closes its line, never gating it again', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const { git, origin, lane, events, ledger } = t
        yield* t.repositories
        const lines = [
          { seq: 17, branch: 'l-q' },
          { seq: 18, branch: 'l-r' },
        ]
        const running = 'batch of 2 on host-a (lane 1) mode=selected'
        yield* Effect.forEach(lines, line => ledger.append(line.seq, line.branch, 'running', running))
        const early = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        yield* t.gate(scripts.split(t, { early, hold: Deferred.await(release), secondRed: false }))
        const first = yield* Effect.forkScoped((yield* lane()).land('selected', lines))
        yield* Deferred.await(early)
        const attach = yield* t.lock
        yield* Fiber.interrupt(first)
        const half = yield* t.main
        assert.deepStrictEqual(yield* events(17), [`running ${running}`], 'the ledger does not say it was pushed yet')
        yield* Deferred.succeed(release, undefined)
        yield* (yield* lane()).land('selected', lines, attach)
        assert.deepStrictEqual(yield* events(17), [`running ${running}`, `pushed (git batch of 1) ${half} gate 1m`])
        const main = yield* t.main
        assert.deepStrictEqual(yield* events(18), [`running ${running}`, `pushed (git batch of 1) ${main} gate 1m`])
        assert.strictEqual(yield* git(origin, ['log', '--format=%s', 'main']), 'l-r\nl-q\nbase')
      }),
    ),
  )

  it.live('a green line another lane outruns every time is gated again, never refused for it, and never pushed on a main it was not gated on', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const { fs, path, queue, git, origin, lane, events } = t
        yield* t.repositories
        // Another lane pushes while this gate runs, every time.
        yield* t.gate(gate =>
          Effect.gen(function* () {
            const [branch = ''] = gate.branches
            const main = yield* t.main
            const sha = yield* t.commit(main, branch)
            yield* t.pushOther
            yield* verdict.ready(gate, branch, sha)

            return 0
          }),
        )
        // One failure is on record already: a second in a row is what refuses a line, and a moved main is none.
        const failures = path.join(queue, '.verify-fails.6')
        yield* fs.writeFileString(failures, '1\n')
        yield* (yield* lane()).land('selected', [{ seq: 6, branch: 'l-f' }])
        assert.strictEqual(yield* fs.readFileString(failures), '1\n')
        const regated = 'running re-gating on new main (lane 1, the other lane pushed first)'
        const requeued = 'queued verified commit not pushed: main-moved; re-gating'
        assert.deepStrictEqual(yield* events(6), [regated, requeued])
        assert.strictEqual(yield* git(origin, ['log', '--format=%s', 'main']), [...Array.replicate('other', 2), 'base'].join('\n'))
      }),
    ),
  )

  /**
   * Lane 1's `l-slow` was green, lost its push and is gated again when lane 2 starts `l-quick`: `again` is that second
   * gate, `quick` every gate of lane 2 (green at once unless given). Both ran to their end, in `seconds` for lane 2.
   */
  const contest = Effect.fnUntraced(function* (
    t: Fixture,
    options: {
      readonly again: (gate: ProgramGate, quickDone: Effect.Effect<void>) => Effect.Effect<number, unknown>
      readonly quick?: (gate: ProgramGate) => Effect.Effect<number, unknown>
      readonly quickLines?: ReadonlyArray<{ readonly seq: number; readonly branch: string }>
      readonly limitSeconds?: number
    },
  ) {
    yield* t.repositories
    const regating = yield* Deferred.make<void>()
    const quickDone = yield* Deferred.make<void>()
    const gates: Array<string> = []
    yield* t.gate(gate =>
      Effect.gen(function* () {
        const [branch = ''] = gate.branches
        gates.push(branch)
        if (branch !== 'l-slow') return yield* (options.quick ?? scripts.onMain(t))(gate)
        if (gates.length > 1) {
          yield* Deferred.succeed(regating, undefined)
          return yield* options.again(gate, Deferred.await(quickDone))
        }
        const sha = yield* t.commit(yield* t.main, branch)
        yield* t.pushOther
        yield* verdict.ready(gate, branch, sha)

        return 0
      }),
    )
    const nextPush = yield* makeNextPush(options.limitSeconds === undefined ? {} : { limitSeconds: options.limitSeconds })
    const slow = yield* t.lane({ beside: { lane: 1, nextPush } })
    const quick = yield* t.lane({ beside: { lane: 2, nextPush } })
    const first = yield* Effect.forkScoped(slow.land('selected', [{ seq: 20, branch: 'l-slow' }]))
    yield* Deferred.await(regating)
    const seconds = yield* elapsed(quick.land('selected', options.quickLines ?? [{ seq: 21, branch: 'l-quick' }]))
    yield* Deferred.succeed(quickDone, undefined)
    yield* Fiber.join(first)
    const log = yield* t.git(t.origin, ['log', '--format=%s', 'main'])
    const states = (seq: number) => Effect.map(t.events(seq), events => events.filter(event => !event.startsWith('note ')).map(event => event.split(' ')[0]))

    return { seconds, log: log.split('\n'), gates, slow: yield* states(20), quick: yield* states(21) }
  })

  it.live('a line that lost its push pushes next: the other lane keeps its green line back, then gates it again', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* contest(t, { again: scripts.onMain(t, 300) })
        assert.deepStrictEqual(ran.log, ['l-quick', 'l-slow', 'other', 'base'])
        assert.deepStrictEqual(ran.slow, ['running', 'pushed'])
        assert.deepStrictEqual(ran.quick, ['running', 'pushed'])
        assert.deepStrictEqual(ran.gates, ['l-slow', 'l-slow', 'l-quick', 'l-quick'])
        assert.deepStrictEqual(
          (yield* t.fs.readFileString(t.path.join(t.queue, 'ledger.tsv'))).match(/push held.*/gu)?.map(note => note.replace(/\d+s/u, 'Ns')),
          ['push held: the other lane lost its push before and goes first (lane 2)', 'push held Ns: lane 1 is done (lane 2)'],
        )
      }),
    ),
  )

  it.live('the other lane pushes at once, without a new gate, when the line that goes first is refused', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* contest(t, { again: gate => Effect.as(Effect.andThen(gate.wait(300), verdict.red(gate, 'l-slow')), 0) })
        assert.deepStrictEqual(ran.log, ['l-quick', 'other', 'base'])
        assert.deepStrictEqual(ran.slow, ['running', 'refused'])
        assert.deepStrictEqual(ran.gates, ['l-slow', 'l-slow', 'l-quick'])
        assert.isAtLeast(ran.seconds, 270, 'it did not wait')
        assert.isBelow(ran.seconds, 600, 'it waited on after the refusal')
      }),
    ),
  )

  it.live('a gate that hangs keeps the other lane back for the limit and no longer: 15 minutes', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        // Shorter than the gate's own budget, which ends a hung gate too.
        const ran = yield* contest(t, {
          limitSeconds: 240,
          again: (gate, quickDone) => Effect.as(Effect.andThen(quickDone, verdict.red(gate, 'l-slow')), 0),
        })
        assert.deepStrictEqual(ran.log, ['l-quick', 'other', 'base'])
        assert.deepStrictEqual(ran.gates, ['l-slow', 'l-slow', 'l-quick'])
        assert.isAtLeast(ran.seconds, 240)
        assert.isBelow(ran.seconds, 400)

        const nextPush = yield* makeNextPush()
        yield* nextPush.take(1)
        assert.deepStrictEqual(yield* nextPush.wait(2), Option.some({ lane: 1, seconds: 900, over: true }))
        assert.isTrue(Option.isNone(yield* nextPush.wait(2)), 'a claim past its limit holds the next line back too')
      }),
    ),
  )

  it.live("a split batch's green half does not get in front of the line that goes first", () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* contest(t, {
          again: scripts.onMain(t, 300),
          quickLines: [
            { seq: 21, branch: 'l-quick' },
            { seq: 22, branch: 'l-other' },
          ],
          quick: gate =>
            Effect.gen(function* () {
              yield* verdict.split(gate)
              const parent = yield* t.main
              const sha = yield* t.commit(parent, 'l-quick')
              yield* verdict.ready(gate, 'l-quick', sha)
              yield* gate.wait(150)
              yield* verdict.ready(gate, 'l-other', yield* t.commit(sha, 'l-other'))

              return 0
            }),
        })
        assert.deepStrictEqual(ran.log, ['l-other', 'l-quick', 'l-slow', 'other', 'base'])
        assert.deepStrictEqual(ran.slow, ['running', 'pushed'])
      }),
    ),
  )

  it.live('a line moved to the front of the queue does not wait: it pushes when green', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        yield* t.ledger.append(21, 'l-quick', 'queued', LandingQueueFiles.movedDetail(19, 'thread-lead'))
        const ran = yield* contest(t, { again: scripts.onMain(t, 300) })
        assert.deepStrictEqual(ran.log, ['l-quick', 'other', 'base'])
        assert.isBelow(ran.seconds, 200)
        assert.deepStrictEqual(ran.gates, ['l-slow', 'l-slow', 'l-quick'])
        assert.deepStrictEqual(ran.slow, ['running', 'queued'])
      }),
    ),
  )

  it.live('a foreign token is never pushed: requeued once, refused the second time', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const { lane, events } = t
        yield* t.repositories
        const before = yield* t.main
        yield* t.gate(gate =>
          Effect.as(
            Effect.flatMap(t.commit('main', 'l-e'), sha => verdict.ready(gate, 'l-e', sha, { token: 'foreign' })),
            0,
          ),
        )
        yield* (yield* lane()).land('selected', [{ seq: 5, branch: 'l-e' }])
        yield* (yield* lane()).land('selected', [{ seq: 5, branch: 'l-e' }])
        assert.deepStrictEqual(yield* events(5), [
          'queued verified commit not pushed: token-mismatch; re-gating',
          'refused verified commit not pushed twice (token-mismatch)',
        ])
        assert.strictEqual(yield* t.main, before)
      }),
    ),
  )

  it.live('a consumer whose lease was taken while its gate ran pushes, records and clears nothing; the new owner lands it once', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const { fs, path, queue, lane, events, ledger } = t
        yield* t.repositories
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        yield* t.gate(gate => Effect.andThen(Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(release)), scripts.green(t)(gate)))
        yield* ledger.append(1, 'l-a', 'running', 'batch of 1 on host-a (lane 1) mode=selected')
        const base = yield* t.main
        const owner = path.join(queue, 'consumer.lock', 'owner')
        const first = yield* Effect.forkScoped((yield* lane()).land('selected', [{ seq: 1, branch: 'l-a' }]))
        yield* Deferred.await(started)
        const attach = yield* t.lock
        // Its heartbeat stalled and another consumer took the lease; then the gate ends and the first consumer wakes.
        yield* fs.writeFileString(owner, '5151 host 0 notre serve\n')
        yield* Deferred.succeed(release, undefined)
        assert.isTrue(Option.isNone(yield* Fiber.join(first)))
        assert.strictEqual(yield* t.main, base, 'the consumer that lost its lease pushed')
        assert.deepStrictEqual(yield* events(1), ['running batch of 1 on host-a (lane 1) mode=selected'])
        assert.isTrue(yield* fs.exists(path.join(queue, 'push.lane1.lock')), 'it released a push lock that is no longer its own')
        const fresh = yield* lane()
        assert.strictEqual(yield* fresh.probe(Option.getOrThrow(attach).token), 'ended', 'it cleared the gate the new owner follows')
        // The new owner (here the same pid again, so the fixture's pusher is its) re-attaches and lands it once.
        yield* fs.writeFileString(owner, `${consumer} host 0 run\n`)
        yield* fresh.land('selected', [{ seq: 1, branch: 'l-a' }], attach)
        const pushed = yield* t.main
        assert.notStrictEqual(pushed, base)
        assert.deepStrictEqual(yield* events(1), ['running batch of 1 on host-a (lane 1) mode=selected', `pushed (git batch of 1) ${pushed} gate 1m`])
      }),
    ),
  )

  it.live('a restart between the push and the ledger write records the pushed gate once, and a second restart records nothing', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const { fs, path, root, queue, gates, git, lander, lane, events, ledger, detached } = t
        yield* t.repositories
        yield* t.gate(scripts.green(t))
        yield* ledger.append(2, 'l-b', 'running', 'batch of 1 on host-a (lane 1) mode=selected')
        // What the dead consumer did: it started the gate, the gate ended, its commit was pushed; then the consumer died.
        const token = `100-${consumer}-1-2`
        const base = LaneGate.attachBase(gates, token)
        yield* fs.writeFileString(path.join(queue, 'push.lane1.lock'), `${token}\thost-a\tl-b \t100\t9999\n`)
        assert.strictEqual(yield* detached.launch(base, `LANDQ_TOKEN=${token} gate l-b `, path.join(root, 'out')), 0)
        assert.strictEqual(yield* detached.follow(base, path.join(root, 'out')), 0)
        yield* git(lander, ['push', '-q', 'origin', '_lander:main'])
        const pushed = yield* t.main
        const fresh = yield* lane()
        assert.strictEqual(yield* fresh.probe(token), 'ended')
        yield* fresh.land('selected', [{ seq: 2, branch: 'l-b' }], Option.some({ token, startedAt: 100 }))
        const once = ['running batch of 1 on host-a (lane 1) mode=selected', `pushed (git batch of 1) ${pushed} gate 1m`]
        assert.deepStrictEqual(yield* events(2), once)
        assert.strictEqual(yield* t.main, pushed)
        // Restarted again before its files were cleared: the lines are recorded, so nothing is recorded twice.
        yield* fs.writeFileString(path.join(queue, 'push.lane1.lock'), `${token}\thost-a\tl-b \t100\t9999\n`)
        yield* (yield* lane()).land('selected', [{ seq: 2, branch: 'l-b' }], Option.some({ token, startedAt: 100 }))
        assert.deepStrictEqual(yield* events(2), once)
      }),
    ),
  )
})
