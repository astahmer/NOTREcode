import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path } from 'effect'
import { LedgerFormat } from '../src/landing-ledger.ts'
import { readRedLog } from '../src/landing-red-log.ts'

/** `landq.sh log <seq>` finds the entry's own gate folder and prints each red step's log in full. */
const ledger = [
  '7\t2026-12-17 20:00:00\tl-old\tqueued\tby=a',
  '7\t2026-12-17 20:01:00\tl-old\trunning\tbatch of 1 on h (lane 1) mode=selected',
  '7\t2026-12-17 20:05:00\tl-old\trefused\tNOT_PUSHED agent-imp-l-old gate=lint reds=lint first={}',
  '8\t2026-12-17 20:10:00\tl-a\tqueued\tby=a',
  '9\t2026-12-17 20:10:00\tintake/pr-9\tqueued\tby=b',
  '8\t2026-12-17 20:11:00\tl-a\trunning\tbatch of 2 on h (lane 1) mode=selected',
  '9\t2026-12-17 20:11:00\tintake/pr-9\trunning\tbatch of 2 on h (lane 1) mode=selected',
  '8\t2026-12-17 20:20:00\tl-a\trefused\tNOT_PUSHED (full reds: landq.sh log 8) agent-imp-l-a gate=lint reds=lint,fmt first={"task":"lint"',
  '9\t2026-12-17 20:20:00\tintake/pr-9\tpushed\t(git batch of 1) abc',
].join('\n')

const lintRecord = JSON.stringify({ task: 'lint', key: 'k', ok: false, millis: 13_568, detail: `x rule-a: first\n${'y'.repeat(500)}\nx rule-b: last` })

describe('landq.sh log', () => {
  it.effect("prints every red step's full log from the entry's own gate folder, never an earlier run's", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const state = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-red-log-' })
      const write = (name: string, text: string) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(path.join(state, 'gate-logs', name)), { recursive: true })
          yield* fs.writeFileString(path.join(state, 'gate-logs', name), text)
        })
      yield* write('20261217-200200-l-a/lint.log', 'an earlier run of the same branch')
      yield* write('20261217-201500-intake/pr-9/lint.log', 'the batch partner gated alone')
      yield* write('20261217-201800-l-a/lint.log', `${lintRecord}\n`)
      yield* write('20261217-201800-l-a/fmt.log', '\u001b[31mplugins/a.ts\u001b[39m (0ms)\n')
      yield* write('20261217-201800-l-a/tests.log', 'not red')
      yield* write('20261217-202500-l-a/lint.log', 'a later run')
      const text = Option.getOrThrow(yield* readRedLog({ rows: LedgerFormat.rows(ledger), seq: 8, state }))

      assert.include(text, `gate log: ${path.join(state, 'gate-logs', '20261217-201800-l-a')}`)
      assert.include(text, '== lint.log\n[lint red 13.6 s]\nx rule-a: first')
      assert.include(text, 'x rule-b: last')
      assert.include(text, '== fmt.log\nplugins/a.ts (0ms)')
      assert.notInclude(text, 'not red')
      assert.notInclude(text, 'earlier run')
      assert.notInclude(text, 'later run')
      assert.isTrue(Option.isNone(yield* readRedLog({ rows: LedgerFormat.rows(ledger), seq: 9, state })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
