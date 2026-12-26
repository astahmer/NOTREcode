import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, FileSystem, Path, PubSub, Stream } from 'effect'
import { pluginsHistory, pluginsRevert, type ReloadOutcome } from '../src/index.ts'
import { born, crash, explode, greet, ticker } from './fixtures.ts'
import { expectTag, platform, workspace } from './workspace.ts'

const probation = { window: '10 seconds', maxDefects: 3 } as const

const nextReverted = (outcomes: PubSub.Subscription<ReloadOutcome>) =>
  Effect.repeat(PubSub.take(outcomes), { until: outcome => outcome._tag === 'Reverted' }).pipe(Effect.flatMap(outcome => expectTag(outcome, 'Reverted')))

/** Defects of every version of plugin `id`; counts are keyed by `id@version`. */
const defectsOf = (counts: ReadonlyMap<string, number>, id: string) =>
  [...counts].filter(([owner]) => owner.startsWith(`${id}@`)).reduce((total, [, count]) => total + count, 0)

/** Calls that die: a defect is a bug, not a typed failure. */
const dieTimes = (times: number, call: Effect.Effect<unknown, unknown>) =>
  Effect.forEach(
    Array.from({ length: times }),
    () => Effect.flatMap(Effect.exit(call), exit => (Exit.hasDies(exit) ? Effect.void : Effect.die(new Error(`expected a defect, got ${String(exit)}`)))),
    { discard: true },
  )

describe.concurrent('probation', () => {
  it.live('a changed plugin that throws during probation is reverted alone; plugins changed with it keep their new version', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'hi' })
      yield* ws.write('project', 'born.plugin.ts', { id: 'born', born: true })
      const { kernel, host } = yield* ws.boot({ probation })
      yield* expectTag(yield* host.reload, 'Reloaded')
      const outcomes = yield* host.subscribe

      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'oops', broken: true })
      yield* ws.write('project', 'born.plugin.ts', { id: 'born', born: true, around: true })
      const both = yield* expectTag(yield* host.reload, 'Reloaded')
      assert.deepStrictEqual(both.changes.changed, ['born', 'greeter'], 'a version that loads fine is accepted; only its behavior can condemn it')
      const token = yield* kernel.invoke(born, {})

      yield* dieTimes(3, kernel.invoke(greet, { name: 'ada' }))
      const reverted = yield* nextReverted(outcomes)
      assert.deepStrictEqual(reverted.plugins, ['greeter'])
      assert.match(reverted.reason, /3 defects in greeter during probation/)
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada', 'the previous greeter serves again')
      assert.strictEqual(yield* kernel.invoke(born, {}), token, 'the plugin changed alongside keeps its new version and module')

      const entries = yield* kernel.invoke(pluginsHistory, {})
      assert.deepStrictEqual(
        entries.map(entry => entry.status),
        ['good', 'reverted', 'active'],
      )
      assert.deepStrictEqual(Object.keys(entries[1]?.refused ?? {}), ['installation/greeter.plugin.ts'])
      assert.strictEqual(entries[2]?.files['project/born.plugin.ts'], entries[1]?.files['project/born.plugin.ts'])
      assert.strictEqual(entries[2]?.files['installation/greeter.plugin.ts'], entries[0]?.files['installation/greeter.plugin.ts'])

      const again = yield* expectTag(yield* host.reload, 'Kept')
      assert.include(again.reason, 'installation/greeter.plugin.ts holds a version that was reverted', 'the file on disk is not retried until it changes')
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'fixed' })
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'fixed ada')
    }).pipe(Effect.provide(platform)),
  )

  it.live('defects are charged to the plugin whose code threw, never to a changed plugin wrapping it', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      yield* ws.write('installation', 'bomber.plugin.ts', { id: 'bomber', bomb: true })
      yield* ws.write('project', 'greeter.plugin.ts', { greeting: 'hi', around: true })
      const { kernel, host } = yield* ws.boot({ probation })
      yield* expectTag(yield* host.reload, 'Reloaded')
      const outcomes = yield* host.subscribe

      yield* ws.write('project', 'greeter.plugin.ts', { greeting: 'hey', around: true })
      yield* expectTag(yield* host.reload, 'Reloaded')
      // Every call passes through the changed greeter's `around` and dies in an inner impl: the unchanged bomber's, or the base's.
      yield* dieTimes(3, kernel.invoke(explode, {}))
      yield* dieTimes(3, kernel.invoke(crash, {}))
      const counts = yield* host.defects
      assert.deepStrictEqual([defectsOf(counts, 'bomber'), defectsOf(counts, 'greeter')], [3, 0])
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'a' }), 'hey a', 'the changed greeter was not condemned')

      yield* ws.write('installation', 'bomber.plugin.ts', { id: 'bomber', bomb: true, born: true })
      const edited = yield* expectTag(yield* host.reload, 'Reloaded')
      yield* dieTimes(3, kernel.invoke(explode, {}))
      const reverted = yield* nextReverted(outcomes)
      assert.deepStrictEqual([reverted.from, reverted.plugins], [edited.entry, ['bomber']], 'its own defects condemn the changed bomber, and only it')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'a' }), 'hey a')
      assert.strictEqual(yield* kernel.invoke(born, {}), 0, 'bomber is back to its previous version')
    }).pipe(Effect.provide(platform)),
  )

  it.live('a newly added plugin that throws during probation is removed again', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'hi' })
      const { kernel, host } = yield* ws.boot({ probation })
      yield* expectTag(yield* host.reload, 'Reloaded')
      const outcomes = yield* host.subscribe
      yield* ws.write('project', 'bomber.plugin.ts', { id: 'bomber', bomb: true })
      yield* expectTag(yield* host.reload, 'Reloaded')
      yield* dieTimes(3, kernel.invoke(explode, {}))
      assert.deepStrictEqual((yield* nextReverted(outcomes)).plugins, ['bomber'])
      assert.strictEqual(yield* kernel.invoke(explode, {}), 'calm')
      yield* expectTag(yield* host.reload, 'Kept')
    }).pipe(Effect.provide(platform)),
  )
})

/** A contribution of each phase that throws before it returns an Effect or a Stream. */
const throwing = [
  ['admit', greet, "admit({ name: 'bug', guard: () => { throw new Error('bug') } })"],
  ['prepare', greet, "prepare({ name: 'bug', map: () => { throw new Error('bug') } })"],
  ['around', greet, "around({ name: 'bug', wrap: () => () => { throw new Error('bug') } })"],
  ['impl', greet, "impl({ name: 'bug', run: () => { throw new Error('bug') } })"],
  ['impl that throws a text', greet, "impl({ name: 'bug', run: () => { throw 'bug' } })"],
  ['finalize', greet, "finalize({ name: 'bug', map: () => { throw new Error('bug') } })"],
  ['observe', greet, "observe({ name: 'bug', tap: () => { throw new Error('bug') } })"],
  ['around of a stream', ticker, "around({ name: 'bug', wrap: () => () => { throw new Error('bug') } })"],
  ['impl of a stream', ticker, "impl({ name: 'bug', run: () => { throw new Error('bug') } })"],
] as const

describe.concurrent('probation of a contribution that throws before it returns its Effect', () => {
  for (const [phase, operation, contribution] of throwing)
    it.live(`${phase}: the version is taken back`, () =>
      Effect.gen(function* () {
        const ws = yield* workspace
        const fs = yield* FileSystem.FileSystem
        yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'hi', around: true })
        const { kernel, host } = yield* ws.boot({ probation: { window: '10 seconds', maxDefects: 1 } })
        yield* expectTag(yield* host.reload, 'Reloaded')
        const outcomes = yield* host.subscribe
        yield* fs.writeFileString(
          ws.fileOf('installation', 'thrower.plugin.ts'),
          `import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect } from 'effect'
import { ${operation === greet ? 'greet' : 'ticker'} as operation } from '../../../test/fixtures.ts'
export default definePlugin({ id: 'thrower', version: '1.0.0', setup: Effect.succeed([contribute(operation).${contribution.replace("name: 'bug'", "name: 'bug', overrides: ['greeter/custom']")}]) })
`,
        )
        yield* expectTag(yield* host.reload, 'Reloaded')
        const call: Effect.Effect<unknown, unknown> = operation === greet ? kernel.invoke(greet, { name: 'ada' }) : Stream.runHead(kernel.stream(ticker, {}))
        const exit = yield* Effect.exit(call)
        assert.strictEqual(Exit.hasDies(exit), phase !== 'observe', 'the caller sees the defect, except an observer is off its path')
        const reverted = yield* nextReverted(outcomes).pipe(Effect.timeout('5 seconds'))
        assert.deepStrictEqual(reverted.plugins, ['thrower'])
        assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada')
      }).pipe(Effect.provide(platform)),
    )
})

describe.concurrent('a restart after a plugin was taken back', () => {
  /** The greeter's second version broke and was taken back; its file still holds it, and the process ended. */
  const takenBack = (imports: 'file' | 'closure') =>
    Effect.gen(function* () {
      const ws = yield* workspace
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'hi' })
      yield* ws.write('project', 'born.plugin.ts', { id: 'born', born: true })
      const { kernel, host } = yield* ws.boot({ imports, probation: { window: '10 seconds', maxDefects: 1 } })
      yield* expectTag(yield* host.reload, 'Reloaded')
      const outcomes = yield* host.subscribe
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'oops', broken: true })
      yield* expectTag(yield* host.reload, 'Reloaded')
      yield* dieTimes(1, kernel.invoke(greet, { name: 'ada' }))
      yield* nextReverted(outcomes).pipe(Effect.timeout('5 seconds'))

      return ws
    })

  for (const imports of ['file', 'closure'] as const) {
    it.live(`imports: ${imports}: the version before it serves, the saved file is left alone, and the next save loads`, () =>
      Effect.gen(function* () {
        const ws = yield* takenBack(imports)
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const saved = yield* ws.read('installation', 'greeter.plugin.ts')
        // Twice: the version a process starts on is the one the next process starts on.
        yield* ws.boot({ imports }).pipe(Effect.flatMap(({ host }) => host.reload))
        const { kernel, host } = yield* ws.boot({ imports })
        yield* expectTag(yield* host.reload, 'Reloaded')
        assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada')
        assert.strictEqual(yield* ws.read('installation', 'greeter.plugin.ts'), saved)
        assert.deepStrictEqual(yield* fs.readDirectory(path.dirname(ws.fileOf('installation', 'x'))), ['greeter.plugin.ts'], 'nothing is left beside it')
        yield* expectTag(yield* host.reload, 'Kept')
        assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada')

        yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'fixed' })
        yield* expectTag(yield* host.reload, 'Reloaded')
        assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'fixed ada')
      }).pipe(Effect.provide(platform)),
    )

    it.live(`imports: ${imports}: a version that cannot be loaded again stays out alone`, () =>
      Effect.gen(function* () {
        const ws = yield* takenBack(imports)
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const blobs = path.join(path.dirname(path.dirname(ws.fileOf('installation', 'x'))), 'history', 'blobs')
        for (const name of yield* fs.readDirectory(blobs))
          if ((yield* fs.readFileString(path.join(blobs, name))).includes("'hi '")) yield* fs.writeFileString(path.join(blobs, name), 'not a plugin (')
        const { kernel, host } = yield* ws.boot({ imports })
        yield* expectTag(yield* host.reload, 'Reloaded')
        assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hello ada', 'the base answers, not the refused version')
        assert.notStrictEqual(yield* kernel.invoke(born, {}), 0, 'the other plugin serves')
      }).pipe(Effect.provide(platform)),
    )
  }
})

describe.concurrent('plugins.revert', () => {
  for (const restoreFiles of [true, false]) {
    it.live(`refuses to remove a later plugin with restoreFiles: ${restoreFiles}`, () =>
      Effect.gen(function* () {
        const ws = yield* workspace
        yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'hi' })
        const { kernel, host } = yield* ws.boot()
        const first = yield* expectTag(yield* host.reload, 'Reloaded')
        yield* ws.write('project', 'born.plugin.ts', { id: 'born', born: true })
        yield* expectTag(yield* host.reload, 'Reloaded')
        const bytes = yield* ws.read('project', 'born.plugin.ts')
        const output = yield* kernel.invoke(born, {})
        const entries = yield* kernel.invoke(pluginsHistory, {})

        const refused = yield* Effect.flip(kernel.invoke(pluginsRevert, { to: first.entry, restoreFiles }))
        if (refused._tag !== 'RevertUnavailable') return assert.fail(`expected RevertUnavailable, got ${refused._tag}`)
        assert.include(refused.reason, 'project/born.plugin.ts')
        assert.include(refused.hint, 'notre plugins history')
        assert.strictEqual(yield* ws.read('project', 'born.plugin.ts'), bytes)
        assert.strictEqual(yield* kernel.invoke(born, {}), output)
        assert.deepStrictEqual(yield* kernel.invoke(pluginsHistory, {}), entries)
      }).pipe(Effect.provide(platform)),
    )
  }

  it.live('a version that holds no plugin file is refused instead of deleting every plugin this installation has', () =>
    Effect.gen(function* () {
      // The first boot of a fresh installation records a `good` version with no plugin file at all (`files: {}`), and
      // `plugins history` offers it like any other: restoring it deletes what was installed afterwards.
      const ws = yield* workspace
      const empty = yield* ws.boot()
      yield* expectTag(yield* empty.host.reload, 'Reloaded')
      const bootstrap = (yield* empty.kernel.invoke(pluginsHistory, {})).find(entry => Object.keys(entry.files).length === 0)
      if (bootstrap === undefined) return assert.fail('the first boot of an empty installation records a version with no file')

      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'hi' })
      const { kernel, host } = yield* ws.boot()
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'a' }), 'hi a')

      const refused = yield* Effect.flip(kernel.invoke(pluginsRevert, { to: bootstrap.id, restoreFiles: true }))
      if (refused._tag !== 'RevertUnavailable') return assert.fail(`expected RevertUnavailable, got ${refused._tag}`)
      assert.include(refused.reason, 'no plugin file')
      assert.include(refused.hint, 'notre plugins remove')
      assert.include(yield* ws.read('installation', 'greeter.plugin.ts'), "version: 'hi'", 'the plugin file is still there')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'a' }), 'hi a', 'the plugin still serves')
    }).pipe(Effect.provide(platform)),
  )

  it.live('reverts in-process to a loaded version and refuses the edits still on disk until they change', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'v1' })
      const { kernel, host } = yield* ws.boot()
      const first = yield* expectTag(yield* host.reload, 'Reloaded')
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'v2' })
      yield* expectTag(yield* host.reload, 'Reloaded')

      const reverted = yield* expectTag(yield* kernel.invoke(pluginsRevert, { to: first.entry, restoreFiles: false }), 'Reverted')
      assert.deepStrictEqual([reverted.from, reverted.target, reverted.plugins], [2, 1, ['greeter']])
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'a' }), 'v1 a')
      assert.include(yield* ws.read('installation', 'greeter.plugin.ts'), "version: 'v2'", 'restoreFiles: false leaves the files alone')
      yield* expectTag(yield* host.reload, 'Kept')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'a' }), 'v1 a', 'a file event does not undo the revert')

      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'v3' })
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'a' }), 'v3 a')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(pluginsRevert, { to: 99, restoreFiles: false })))._tag, 'RevertUnavailable')
    }).pipe(Effect.provide(platform)),
  )

  it.live('after a restart, restoreFiles writes an earlier version back and serves it', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'v1' })
      const before = yield* ws.boot()
      const v1 = yield* expectTag(yield* before.host.reload, 'Reloaded')
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'v2' })
      yield* expectTag(yield* before.host.reload, 'Reloaded')

      // A fresh process: a new kernel and host reading the same history. v1's module is not in this host's memory.
      const after = yield* ws.boot()
      yield* expectTag(yield* after.host.reload, 'Reloaded')
      assert.strictEqual(yield* after.kernel.invoke(greet, { name: 'a' }), 'v2 a')
      const refused = yield* Effect.flip(after.kernel.invoke(pluginsRevert, { to: v1.entry, restoreFiles: false }))
      assert.include(refused._tag === 'RevertUnavailable' ? refused.reason : refused._tag, 'pass restoreFiles: true')

      yield* expectTag(yield* after.kernel.invoke(pluginsRevert, { to: v1.entry, restoreFiles: true }), 'Reverted')
      assert.strictEqual(yield* after.kernel.invoke(greet, { name: 'a' }), 'v1 a')
      assert.include(yield* ws.read('installation', 'greeter.plugin.ts'), "version: 'v1'", 'the files on disk are v1 again')
      assert.strictEqual((yield* after.host.reload)._tag, 'Unchanged')
    }).pipe(Effect.provide(platform)),
  )

  it.live('a restart serving the same files keeps the active entry; serving other files settles it as good', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'v1' })
      const first = yield* ws.boot()
      const v1 = yield* expectTag(yield* first.host.reload, 'Reloaded')
      const again = yield* ws.boot()
      yield* expectTag(yield* again.host.reload, 'Reloaded')
      const unchanged = yield* again.kernel.invoke(pluginsHistory, {})
      assert.deepStrictEqual(
        unchanged.map(entry => [entry.id, entry.status]),
        [[v1.entry, 'active']],
        'a one-shot command restarting on the same files does not grow the history',
      )

      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'v2' })
      const third = yield* ws.boot()
      yield* expectTag(yield* third.host.reload, 'Reloaded')
      const statuses = (yield* third.kernel.invoke(pluginsHistory, {})).map(entry => entry.status)
      assert.deepStrictEqual(statuses, ['good', 'active'], 'exactly one entry is active after a restart on new files')
    }).pipe(Effect.provide(platform)),
  )

  it.live('a restore that does not load writes the previous files back and keeps serving', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(ws.fileOf('installation', 'helper.ts'), 'export {}\n')
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'v1', helper: true })
      const before = yield* ws.boot()
      const v1 = yield* expectTag(yield* before.host.reload, 'Reloaded')
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'v2' })
      yield* expectTag(yield* before.host.reload, 'Reloaded')
      // v1 depends on a file that is gone by the time it is restored.
      yield* ws.remove('installation', 'helper.ts')

      const after = yield* ws.boot()
      yield* expectTag(yield* after.host.reload, 'Reloaded')
      const kept = yield* expectTag(yield* after.kernel.invoke(pluginsRevert, { to: v1.entry, restoreFiles: true }), 'Kept')
      assert.include(kept.reason, 'the previous files were written back')
      assert.include(yield* ws.read('installation', 'greeter.plugin.ts'), "version: 'v2'", 'never leaves a directory that did not load')
      assert.strictEqual(yield* after.kernel.invoke(greet, { name: 'a' }), 'v2 a')
      assert.strictEqual((yield* after.host.reload)._tag, 'Unchanged')
      assert.strictEqual((yield* after.kernel.invoke(pluginsHistory, {})).at(-1)?.status, 'rejected')
    }).pipe(Effect.provide(platform)),
  )
})
