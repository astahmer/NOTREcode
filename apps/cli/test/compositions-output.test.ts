import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import { Effect, type Scope } from 'effect'
import { renderOutput, TableLayout } from '@notrecode/runtime-contracts/render'
import { entries as mcpRows } from '@notrecode/mcp/exposures'
import { presentation } from '../../../packages/cli-plugin/src/presentation.ts'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * What `notre compositions get|blocks`, `notre events recent` and `notre watchtower sources` draw on a terminal (CLI output,
 * second pass: the groups CC12 owns). Each command used to print its operation's JSON; the assertions below are the
 * screen a person reads instead — a header and rows, an empty state naming one next command, and no line wider than the
 * 80 cells a capture is taken at (`cli-output-2/check2.py` overflow rule).
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** The lines a command printed on stdout, without the trailing blank the output service leaves. */
const linesOf = (stdout: string): ReadonlyArray<string> => stdout.replace(/\n$/u, '').split('\n')

/** Every line fits the width a capture is taken at: the finding `overflow` the auditor flags per capture. */
const assertFits = (stdout: string) => {
  for (const line of linesOf(stdout)) assert.isAtMost(presentation.cellWidth(line), 80, `overflows 80 cells: ${line}`)
}

describe('compositions, events and watchtower draw a screen, not their JSON', () => {
  live('compositions get with nothing stored says what runs instead, and what to do next', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const got = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['compositions', 'get'] })
      assert.isTrue(got.success, got.output)
      const lines = linesOf(got.stdout)
      assert.strictEqual(lines[0], 'no stored composition; every operation runs its default', 'the empty state names what runs instead')
      assert.match(lines[1] ?? '', /^next: notre compositions propose /u, 'and the one command that stores a version')
      assert.notInclude(got.stdout, 'createdAt: 0', 'no stamp the read never filled')
      assert.notInclude(got.stdout, '"format"', 'and not the document `--json` prints')
      assertFits(got.stdout)
    }),
  )

  live('compositions get on a stored version names it, who saved it and what it rules', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
      const configured = yield* notre(
        'operations',
        'configure',
        '--changes',
        JSON.stringify([{ contribution: 'reviews/review-comments', band: 'policy' }]),
        '--message',
        'review comments first',
      )
      assert.isTrue(configured.success, configured.output)
      const got = yield* notre('compositions', 'get')
      assert.isTrue(got.success, got.output)
      const lines = linesOf(got.stdout)
      assert.match(lines[0] ?? '', /^composition v1(?: · .*)?$/u, 'the version a person names it by')
      assert.include(got.stdout, 'review comments first', 'the message the save carried')
      assert.include(got.stdout, 'reviews/review-comments', 'and the rule the version sets')
      assert.notInclude(got.stdout, '"contributions"', 'not the document `--json` prints')
      assertFits(got.stdout)
    }),
  )

  live('compositions get --json still answers the stored document, byte for byte', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
      // The escape hatch prints an operation's output with no render at all: the render must not change what a script reads.
      const plain = yield* notre('ops', 'run', 'compositions.get', '--json')
      assert.isTrue(plain.success, plain.output)
      const rendered = yield* notre('compositions', 'get', '--json')
      assert.isTrue(rendered.success, rendered.output)
      assert.strictEqual(rendered.stdout, plain.stdout, '--json is the operation output, unchanged by the render')
      assert.include(rendered.stdout, '"createdAt": 0', 'the stamp the text drops is still there for a reader')
    }),
  )

  live('compositions blocks lists one row per building block with the phases it fits', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const got = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['compositions', 'blocks'] })
      assert.isTrue(got.success, got.output)
      const lines = linesOf(got.stdout)
      const header = lines[0] ?? ''
      assert.match(header, /^\s*BLOCK\s+PHASES\s+WHAT$/u, 'a header naming what each column holds')
      assert.include(got.stdout, 'deny', 'the block `compositions` itself provides')
      assert.notInclude(got.stdout, '"phases"', 'not the operation JSON')
      assertFits(got.stdout)
    }),
  )

  live('events recent with nothing retained names the command that publishes one', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const empty = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['events', 'recent'] })
      assert.isTrue(empty.success, empty.output)
      const lines = linesOf(empty.stdout)
      assert.strictEqual(lines.length, 1, `one empty state, not a bare []: ${empty.stdout}`)
      assert.match(lines[0] ?? '', /^no events retained; next: notre events publish --source \S+ --type \S+$/u)
      assert.notInclude(empty.stdout, '[]')
    }),
  )

  it('events recent lays the retained events out under a header, and drops the payload a reader replays', () => {
    // The retained ring is per process, so one `notre` cannot publish an event another reads: the row is the spec's, fed the
    // shape `events.publish` answers (contracts.ts `HarnessEvent`), laid out at the width a capture is taken at.
    const spec = mcpRows.find((entry): entry is Extract<Exposure, { _tag: 'Tool' }> => entry._tag === 'Tool' && entry.operation === 'events.recent')?.render
    assert.isDefined(spec)
    const rendered = renderOutput({
      spec,
      output: [
        { id: 'e1', seq: 1, at: 0, source: 'cc12', type: 'cc12.ping', subject: 'one subject a person reads', data: { raw: 'frame' } },
        { id: 'e2', seq: 2, at: 1, source: 'mcp:server', type: 'notifications/tools/list_changed', subject: null, data: null },
      ],
    })
    assert.isDefined(rendered)
    if (rendered === undefined) return
    const lines = (rendered.table === undefined ? rendered.lines : TableLayout.lines({ table: rendered.table, after: rendered.after, width: 80 })).map(
      line => line.text,
    )
    assert.match(lines[0] ?? '', /^SEQ\s+SOURCE\s+TYPE\s+SUBJECT$/u, 'a header naming what each column holds')
    assert.include(lines.join('\n'), 'cc12.ping', 'the type a person reads')
    assert.notInclude(lines.join('\n'), 'frame', 'not the retained payload `--json` answers')
    for (const line of lines) assert.isAtMost(presentation.cellWidth(line), 80, `overflows 80 cells: ${line}`)
  })

  live('watchtower sources lists one row per watched project, its cohort and when it was last scanned', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const got = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['watchtower', 'sources'] })
      assert.isTrue(got.success, got.output)
      const lines = linesOf(got.stdout)
      assert.match(lines[0] ?? '', /^\s*SOURCE\s+NAME\s+COHORT\s+LAST SCAN\s+HEAD$/u, 'a header naming what each column holds')
      assert.include(got.stdout, 't3code', 'the harnesses watchtower tracks by default')
      assert.notInclude(got.stdout, '"lastScanAt"', 'not the operation JSON')
      assertFits(got.stdout)
    }),
  )
})
