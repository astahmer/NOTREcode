import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { cursorOf, emptyLines, followTimeline, rowLines } from '@notrecode/activity/cli/activity'
import type { ActivityEntry } from '@notrecode/activity/contracts'
import { activityExposureEntries } from '@notrecode/activity/exposures'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { Effect, Fiber, FileSystem, Path, Ref, Schema, type Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { runCliIn, startCli } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * `notre activity -f` (plans/activity-log.md, lead decision 1): the timeline polled with a cursor (`at|id`), so the rows a
 * reader already saw never print twice and a row that appears later prints once. The loop is driven by the test clock;
 * the last case proves the flag reaches the real CLI, which keeps running after its first page.
 */

const row = (at: number, over: Partial<ActivityEntry> = {}): ActivityEntry => ({
  id: `plugin:${at}`,
  kind: 'plugin',
  at,
  level: 'info',
  title: `row ${at}`,
  detail: null,
  thread: null,
  project: null,
  inspect: 'notre plugins history',
  ...over,
})

/** One page of the timeline, as `activity.list` answers it. */
const page = (entries: ReadonlyArray<ActivityEntry>) => ({ entries, kinds: [{ kind: 'plugin', state: 'ok' as const, count: entries.length, message: null }] })

describe('notre activity -f: the cursor', () => {
  it.effect('prints only the entries that appeared after the last one printed, once, on the test clock', () =>
    Effect.gen(function* () {
      const pages = yield* Ref.make([page([row(3), row(2)]), page([row(4), row(3), row(2)])])
      const emitted = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([])
      const call = Ref.modify(pages, (all: ReadonlyArray<ReturnType<typeof page>>) => {
        const [head, ...rest] = all
        return [head ?? page([]), rest] as const
      })
      const fiber = yield* Effect.forkScoped(
        followTimeline({
          call,
          emit: next => Ref.update(emitted, all => [...all, next.entries.map(entry => entry.title)]),
          intervalMs: 1000,
          initial: cursorOf([row(3), row(2)]),
        }),
      )
      // One tick prints nothing: the page repeats what the first page already showed.
      yield* TestClock.adjust(1000)
      yield* Effect.yieldNow
      assert.deepStrictEqual(yield* Ref.get(emitted), [], 'a page with no new entry prints nothing')
      // The next tick sees one entry that is newer: exactly that one prints.
      yield* TestClock.adjust(1000)
      yield* Effect.yieldNow
      assert.deepStrictEqual(yield* Ref.get(emitted), [['row 4']])
      yield* Fiber.interrupt(fiber)
    }),
  )

  it.effect('two entries at the same millisecond both print, in the page’s order', () =>
    Effect.gen(function* () {
      const pages = yield* Ref.make([page([row(5, { id: 'plugin:b' }), row(5, { id: 'plugin:a' })])])
      const emitted = yield* Ref.make<ReadonlyArray<string>>([])
      const call = Ref.modify(pages, (all: ReadonlyArray<ReturnType<typeof page>>) => {
        const [head, ...rest] = all
        return [head ?? page([]), rest] as const
      })
      const fiber = yield* Effect.forkScoped(
        followTimeline({
          call,
          emit: next => Ref.update(emitted, all => [...all, ...next.entries.map(entry => entry.id)]),
          intervalMs: 1000,
          initial: cursorOf([]),
        }),
      )
      yield* TestClock.adjust(1000)
      yield* Effect.yieldNow
      yield* TestClock.adjust(1000)
      yield* Effect.yieldNow
      // Both share one millisecond: the id breaks the cursor tie, and both print (newest first, as the page lists them).
      assert.deepStrictEqual(yield* Ref.get(emitted), ['plugin:b', 'plugin:a'])
      yield* Fiber.interrupt(fiber)
    }),
  )
})

/**
 * One timeline row as a person reads it: how long ago, which kind, what happened and the command that digs in. The age
 * replaces the ISO stamp, the level only prints when it is louder than `info`, and the command is the whole one a reader
 * pastes — never cut, whatever the terminal.
 */
describe('notre activity: one row', () => {
  const now = 1_700_000_000_000

  it('reads as how long ago, which kind, what happened, then the command that digs in', () => {
    const lines = rowLines({
      entries: [row(now - 120_000, { kind: 'run', title: 'agent turn completed', inspect: 'notre runs show 6fa197dc' })],
      now,
      width: 80,
    })
    assert.deepStrictEqual(lines, ['2m      run      agent turn completed  next: notre runs show 6fa197dc'])
  })

  it('prints the level only when it is warn or error, and then as the word a reader knows', () => {
    const [quiet] = rowLines({ entries: [row(now - 1_000)], now, width: 80 })
    assert.notInclude(quiet ?? '', 'info', 'an info row says nothing about its level')
    const [loud] = rowLines({ entries: [row(now - 1_000, { level: 'warn', title: 'agent retried' })], now, width: 80 })
    assert.include(loud ?? '', '! warn agent retried', 'a warning is named in a word, with the glyph repeating it')
    const [bad] = rowLines({ entries: [row(now - 1_000, { level: 'error', title: 'agent turn failed' })], now, width: 80 })
    assert.include(bad ?? '', '✗ error agent turn failed')
  })

  it('keeps a long title and the command whole inside 80 cells', () => {
    const command = 'notre runs show 6fa197dc-0000-4000-8000-000000000000'
    const lines = rowLines({
      entries: [row(now - 90_000_000, { kind: 'decision', title: '推奨モデルの切り替えを承認しました 🚀 そのまま続行します', inspect: command })],
      now,
      width: 80,
    })
    for (const line of lines) assert.isAtMost(presentation.cellWidth(line), 80, `${line} fits 80 cells`)
    assert.include(lines.join('\n'), command, 'the command a reader pastes is never cut')
  })

  it('an empty window says what is empty and names the one read that widens it', () => {
    assert.deepStrictEqual(emptyLines(), [
      'No activity in this window.',
      'next: notre activity --since 7d — or narrow it to the sources that matter with `notre activity --kinds run,plugin`',
    ])
  })
})

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

/**
 * `activity.list`'s text is one declaration in `@notrecode/activity/exposures`, which the CLI, the TUI and the palette all
 * read: an empty window says what it is and names the one command that widens it, rather than stopping the reader.
 */
describe('notre activity: the empty window', () => {
  it.effect('names the next command in the declaration every channel reads', () =>
    Effect.gen(function* () {
      const declared = activityExposureEntries.find(entry => entry._tag === 'Tool' && entry.operation === 'activity.list')
      const spec = yield* Schema.decodeUnknownEffect(RenderSpec)(declared === undefined ? {} : declared.render)
      const rendered = renderOutput({ spec, output: { entries: [], kinds: [{ kind: 'plugin', state: 'ok', count: 0, message: null }] } })
      if (rendered === undefined) return yield* Effect.die('activity.list declares no text rendering')
      const text = rendered.lines.map(line => line.text).join('\n')
      assert.include(text, 'No activity in this window.')
      assert.include(text, 'notre activity --since 7d', 'an empty timeline names how to widen the window')
      assert.include(text, '--kinds', 'and how to narrow it to the sources that matter')
    }),
  )

  it.effect('renders a row with the command that digs in, and no level for an info row', () =>
    Effect.gen(function* () {
      const declared = activityExposureEntries.find(entry => entry._tag === 'Tool' && entry.operation === 'activity.list')
      const spec = yield* Schema.decodeUnknownEffect(RenderSpec)(declared === undefined ? {} : declared.render)
      const rendered = renderOutput({ spec, output: page([row(1_700_000_000_000, { title: 'timekeeper active' })]) })
      if (rendered === undefined) return yield* Effect.die('activity.list declares no text rendering')
      const text = rendered.lines.map(line => line.text).join('\n')
      assert.include(text, 'plugin    timekeeper active  next: notre plugins history', 'the row ends with the command')
      assert.notInclude(text, 'info', 'an info row says nothing about its level')
    }),
  )
})

/** A plugin file that loads without touching a capability: enough for the plugin host to record one generation. */
const plugin = `import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect } from 'effect'

export default definePlugin({ id: 'timekeeper', version: '1.0.0', setup: Effect.succeed([]) })
`

describe('notre activity -f: the CLI', () => {
  live(
    'prints its first page, then keeps following instead of exiting',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        // Inside the package, so the plugin file's bare imports resolve from this package's node_modules.
        const home = path.join(import.meta.dirname, '..', '.runtime', `${WallClock.randomId()}`)
        yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(home, { recursive: true })))
        yield* fs.makeDirectory(path.join(home, 'plugins'), { recursive: true })
        yield* fs.writeFileString(path.join(home, 'plugins', 'timekeeper.plugin.ts'), plugin)
        // `--help` writes the cached command manifest, so `activity` resolves before the follow run.
        const help = yield* runCliIn({ home, project: dirs.project, args: ['--help'] })
        assert.strictEqual(help.exitCode, 0, help.output)

        const follow = yield* startCli({ home, project: dirs.project, args: ['activity', '-f', '--interval', '50', '--since', '2h', '--kinds', 'plugin'] })
        const first = yield* follow.nextLine
        assert.include(first, 'timekeeper active', 'the first page is the timeline that already exists')
        assert.include(first, 'next: notre plugins history', 'the row itself names the command that digs in')
        // Still running: `stop` is what ends it, exactly like Ctrl-C on a tail.
        const stopped = yield* follow.stop
        assert.strictEqual(stopped.stderr.trim(), '', 'the row is the whole answer, so stderr carries no second hint')
      }),
    // Two CLI boots (the manifest, then the follow), each loading the runtime and its plugin host.
    90_000,
  )
})
