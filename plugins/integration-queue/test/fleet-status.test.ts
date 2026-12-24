import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { TestClock } from 'effect/testing'
import { LedgerFormat } from '../src/landing-ledger.ts'
import { LandingStatusView, makeLandingStatus } from '../src/landing-status.ts'

/**
 * `landq.sh status` and `unlock` from TypeScript (integration-queue-step2 S3b): the shell stub's consumer-lock checks
 * (the retired tooling/land-queue/test/landq-stub.sh: stale owner, heartbeat, unreachable host, idle/dead/alive sentences) on a
 * scratch queue folder, with the process probes answered by the test.
 */
const t0 = Date.parse('2026-12-13T12:00:00')
const now = Math.floor(t0 / 1000)

const fixture = (live: ReadonlySet<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-status-' })
    yield* TestClock.setTime(t0)
    const status = yield* makeLandingStatus({
      directory,
      landers: 'm1 cachyos local',
      lanes: 2,
      limits: { heartbeatStaleSeconds: 300, maxSelectedSeconds: 900, repairSeconds: 600 },
      probes: { localHost: 'queue', alive: (host, pid) => Effect.succeed(live.has(`${host}:${pid}`)) },
    })
    const write = (file: string, text: string) => fs.writeFileString(path.join(directory, file), text)
    const lock = (pid: string, host: string, beat: number) =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.join(directory, 'consumer.lock'), { recursive: true })
        yield* write('consumer.lock/owner', `${pid} ${host} ${String(now - 10)} landq run\n`)
        yield* write('consumer.lock/heartbeat', `${String(beat)}\n`)
      })
    const at = (secondsAgo: number) => LedgerFormat.time(t0 - secondsAgo * 1000)

    return { fs, path, directory, status, write, lock, at }
  })

describe('fleet status', () => {
  it.effect('names an idle consumer, a dead one with the one recovery command, and a live one with its lease age', () =>
    Effect.gen(function* () {
      const { status, write, lock, at } = yield* fixture(new Set(['queue:42']))
      assert.match(yield* status.text(false), /^consumer: idle \(no pending lines\)$/mu)
      yield* write('ledger.tsv', `1\t${at(60)}\ta\tqueued\tby=x\n2\t${at(50)}\tb\tqueued\tby=x\n`)
      assert.match(yield* status.text(false), /^consumer: DEAD — 2 lines pending, run: nohup bash landq\.sh run >> landq\/consumer\.log 2>&1 &$/mu)
      yield* lock('42', 'queue', now - 7)
      assert.match(yield* status.text(false), /^consumer: alive \(pid 42 on queue, lease 7s old, 2 lines pending\)$/mu)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a gone pid, a heartbeat older than five minutes and a host that does not answer are stale', () =>
    Effect.gen(function* () {
      const { status, lock } = yield* fixture(new Set(['queue:42']))
      yield* lock('999', 'queue', now)
      assert.match(yield* status.text(false), /idle \(no pending lines; a stale lock is left by pid 999 on queue — bash landq\.sh unlock clears it\)/u)
      yield* lock('42', 'queue', now - 1000)
      assert.match(yield* status.text(false), /stale lock/u)
      yield* lock('42', 'queue', now)
      assert.notMatch(yield* status.text(false), /stale lock/u)
      yield* lock('123', 'gonehost', now)
      assert.match(yield* status.text(false), /stale lock is left by pid 123 on gonehost/u)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect(
    'a live owner with a fresh heartbeat whose batch splits past 1300 s is busy, never dead (2026-12-21: lane 1 read as DEAD and lost a READY line)',
    () =>
      Effect.gen(function* () {
        const { status, write, lock, at } = yield* fixture(new Set(['queue:42']))
        yield* lock('42', 'queue', now - 59)
        yield* write('ledger.tsv', `1\t${at(1000)}\ta\trunning\tbatch of 1 on m1 (lane 1) mode=selected\n`)
        assert.match(yield* status.text(false), /alive \(pid 42/u)
        yield* write(
          'ledger.tsv',
          `1\t${at(1300)}\ta\trunning\tbatch of 2 on m1 (lane 1) mode=selected\n2\t${at(1300)}\tb\trunning\tbatch of 2 on m1 (lane 1) mode=selected\n`,
        )
        yield* write('lane1', `m1\t${String(now - 1300)}\t1:a 2:b\n`)
        yield* write(
          `.out.lane1.${String(now - 1300)}123`,
          'BATCH_FAILED gate=tests reds new=7 already-red-on-main=5 flaky=0; first new: x; bisecting 2 into 1+1\nRERUN_ALONE tests x\nBATCH_FAILED gate=tests reds new=6 already-red-on-main=9 flaky=0; first new: y; bisecting 2 into 1+1\n',
        )
        const text = yield* status.text(false)
        assert.match(text, /^consumer: busy \(pid 42 on queue, heartbeat 59s old, a batch running 1300s, 0 lines pending\)$/mu)
        assert.match(text, /^lane 1: m1 \(1300s\) 1:a 2:b — red 2x, bisecting \(tests: new reds 7, x, then tests: new reds 6, y\), gate 3$/mu)
        assert.isTrue(yield* status.alive(yield* status.owner))
        assert.strictEqual((yield* status.unlock())._tag, 'Alive')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('says that a gate repairs generated files, for how long and until when, then how long it took (2026-12-24: 3723 read as stuck)', () =>
    Effect.gen(function* () {
      const { status, write } = yield* fixture(new Set())
      const started = now - 700
      yield* write('lane1', `m1\t${String(started)}\t1:a\n`)
      const lane = (output: string) =>
        Effect.gen(function* () {
          yield* write(`.out.lane1.${String(started)}123`, output)

          return (yield* status.text(false)).split('\n').find(line => line.startsWith('lane 1:'))
        })
      const open = `DERIVED_REPAIR started ${String(now - 158)} (generated files)\n`
      const ended = `DERIVED_REPAIR ended ${String(now - 158)} ${String(now - 10)} (generated files, 148s)\n`
      assert.strictEqual(yield* lane('gate starts\n'), 'lane 1: m1 (700s) 1:a')
      assert.strictEqual(yield* lane(open), 'lane 1: m1 (700s) 1:a — repairs generated files (158s of 600s)')
      assert.strictEqual(yield* lane(open + ended), 'lane 1: m1 (700s) 1:a — generated files repaired in 148s')
      // The next gate of a split batch has repaired nothing, also when the end is noted after the gate's own last line.
      const next = yield* lane(`${open}BATCH_FAILED gate=tests x; bisecting 2 into 1+1\n${ended}`)
      assert.match(next ?? '', /bisecting/u)
      assert.notMatch(next ?? '', /generated files/u)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it('names every red step of a split batch and its first finding, never a question mark (2026-12-24: two lint findings read as `new reds ?`)', () => {
    const split = (line: string) => LandingStatusView.splits(`${line}\n`)
    assert.deepStrictEqual(
      split('BATCH_FAILED gate=lint over cap: a exports 1 > 0; a/git.ts:103 unused; static-diff lint: unknown — no record; bisecting 4 into 2+2'),
      ['lint: over cap: a exports 1 > 0; a/git.ts:103 unused'],
    )
    assert.deepStrictEqual(
      split(
        'BATCH_FAILED gate=typecheck a.ts(1,2): error TS1: no | also red tests: reds new=2 already-red-on-main=0 flaky=0; first new: b.test.ts > c; reran alone on m1; bisecting 3 into 1+2',
      ),
      ['typecheck: a.ts(1,2): error TS1: no | tests: new reds 2, b.test.ts > c'],
    )
    assert.deepStrictEqual(split('BATCH_FAILED gate=gates ; bisecting 2 into 1+1'), ['gates'])
    assert.deepStrictEqual(split('BATCH_FAILED gate=lint a.ts:1 no-x: bad; gating 3 again without 1 withdrawn'), ['lint: a.ts:1 no-x: bad'])
  })

  it.effect('counts how often a line lost its push, in text and JSON, and says nothing of a line that lost none', () =>
    Effect.gen(function* () {
      const { status, write, at } = yield* fixture(new Set())
      const row = (seq: number, state: string, detail: string) => `${String(seq)}\t${at(60)}\tl-${String(seq)}\t${state}\t${detail}\n`
      yield* write(
        'ledger.tsv',
        [
          row(1, 'queued', 'by=x'),
          row(1, 'running', 'batch of 1 on m1 (lane 1) mode=selected'),
          row(1, 'running', 're-gating on new main (lane 1, the other lane pushed first)'),
          row(1, 'queued', 'verified commit not pushed: main-moved; re-gating'),
          row(1, 'running', 'batch of 1 on m1 (lane 1) mode=selected'),
          row(2, 'queued', 'verified commit not pushed: fetch-failed (git: x); re-gating'),
        ].join(''),
      )
      const text = yield* status.text(false)
      assert.match(text, / l-1 +running {2}lost its push 2x; batch of 1 on m1/u)
      assert.match(text, / l-2 +queued {2}verified commit not pushed: fetch-failed/u)
      const json = yield* status.json(false)
      assert.strictEqual(json.match(/"lostPushes":2/gu)?.length, 1)
      assert.strictEqual(json.match(/lostPushes/gu)?.length, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('unlock never removes a live lock and removes a dead one', () =>
    Effect.gen(function* () {
      const { fs, path, directory, status, lock } = yield* fixture(new Set(['queue:42']))
      yield* lock('42', 'queue', now)
      const alive = yield* status.unlock()
      assert.strictEqual(alive._tag, 'Alive')
      assert.isTrue(yield* fs.exists(path.join(directory, 'consumer.lock')))
      yield* lock('999', 'queue', now)
      assert.deepStrictEqual(yield* status.unlock(), { _tag: 'Unlocked' })
      assert.isFalse(yield* fs.exists(path.join(directory, 'consumer.lock')))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('prints a fleet line naming each lander behind the probated notre, and none before the first push', () =>
    Effect.gen(function* () {
      const { status, write } = yield* fixture(new Set())
      yield* write('lander', 'm1\n')
      assert.notInclude(yield* status.text(false), 'fleet:')
      yield* write(
        'fleet-versions.tsv',
        `probated\t${'a'.repeat(40)}\tt\tok\nm1\t${'a'.repeat(40)}\tt\tok\ncachyos\t${'b'.repeat(40)}\tt\tok\ncachyos\t${'a'.repeat(40)}\tt\tfailed install\n`,
      )
      const line = 'fleet: notre aaaaaaaaaaaa probated; behind: cachyos (notre bbbbbbbbbbbb behind aaaaaaaaaaaa; last push failed install)'
      assert.strictEqual((yield* status.text(false)).split('\n')[2], line)
      // SAFETY: status.json writes this exact shape with JSON.stringify in landing-status.ts.
      assert.strictEqual((JSON.parse(yield* status.json(false)) as { fleet: string | null }).fleet, line)
      yield* write('fleet-versions.tsv', `probated\t${'a'.repeat(40)}\tt\tok\nm1\t${'a'.repeat(40)}\tt\tok\ncachyos\t${'a'.repeat(40)}\tt\tok\n`)
      assert.strictEqual((yield* status.text(false)).split('\n')[2], 'fleet: every lander on notre aaaaaaaaaaaa')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('prints the lander, the skipped hosts, each lane and the entries as the shell does; JSON carries the same', () =>
    Effect.gen(function* () {
      const { status, write, at } = yield* fixture(new Set())
      yield* write('lander', 'm1\n')
      yield* write('lander.skipped', 'cachyos (unreachable)\n')
      yield* write('lane1', `m1\t${String(now - 30)}\t3:c\n`)
      yield* write('lane2', 'idle\n')
      const rows = Array.from({ length: 12 }, (_, i) => `${String(i + 1)}\t${at(100 - i)}\tl${String(i + 1)}\tpushed\tok\n`).join('')
      yield* write('ledger.tsv', `${rows}3\t${at(5)}\tl3\trunning\tbatch of 1 on m1 (lane 1) mode=selected\n`)
      const lines = (yield* status.text(false)).split('\n')
      assert.strictEqual(lines[1], 'lander: m1 (candidates: m1 cachyos local; skipped: cachyos (unreachable))')
      assert.deepStrictEqual(lines.slice(2, 4), ['lane 1: m1 (30s) 3:c', 'lane 2: idle'])
      assert.deepStrictEqual(
        lines.slice(4).map(line => line.trim().split(/\s+/u)[0]),
        ['3', '4', '5', '6', '7', '8', '9', '10', '11', '12'],
      )
      assert.strictEqual(lines[4], `    3  ${at(5)} l3                           running  batch of 1 on m1 (lane 1) mode=selected`)
      // SAFETY: status.json writes this exact shape with JSON.stringify a few lines up in landing-status.ts.
      const json = JSON.parse(yield* status.json(true)) as { pending: number; lander: string; entries: ReadonlyArray<{ seq: number }> }
      assert.deepStrictEqual([json.pending, json.lander, json.entries.length], [0, 'm1', 12])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
