import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import type { Message } from '@notrecode/threads/contracts'
import { human } from '@notrecode/kernel-test/invocation'
import { Effect, FileSystem, Layer, Path, Result, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { makeParticipantsPlugin, participantsSet } from '../../../plugins/participants/src/index.ts'
import { callerOf } from '../src/caller.ts'
import { messageText } from '@notrecode/threads/cli/message-text'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'
import { remoteParity } from './parity.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** In-process CLI run on the real Node platform; a scoped test for its temp directories, no error left untyped. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const said = [{ _tag: 'Text', text: 'hello' }] as const

const message = (author: Message['author'], seq = 1): Message => ({
  id: `m${seq}`,
  thread: 't1',
  seq,
  parts: [...said],
  author,
  onBehalfOf: null,
  correlationId: `c${seq}`,
  at: 0,
})

const local = { id: 'local', kind: 'human' as const, installation: null }
const defaultAgent = { id: 'agent:default', kind: 'agent' as const, installation: null }
const librarian = { id: 'agent:librarian', kind: 'agent' as const, installation: null }

describe('message text author labels', () => {
  it('prints the kind:id it always printed when no name map is given', () => {
    assert.strictEqual(messageText.authorOf(message(local)), 'human:local')
    assert.strictEqual(messageText.authorOf(message(defaultAgent)), 'agent:default')
  })

  it('puts a display name in front of the kind:id, and changes no line whose name is the id', () => {
    const names = new Map([
      ['local', 'Ada Lovelace'],
      ['agent:default', 'default'],
      ['agent:librarian', 'Librarian'],
    ])
    assert.strictEqual(messageText.authorOf(message(local), names), 'Ada Lovelace (human:local)')
    assert.strictEqual(messageText.authorOf(message(defaultAgent), names), 'agent:default', 'the agent preset name is the label already')
    assert.strictEqual(messageText.authorOf(message(librarian), names), 'Librarian (agent:librarian)')
  })

  it('never prefixes a kind twice, and keeps the name first', () => {
    const names = new Map([['human:bob', 'Bob']])
    assert.strictEqual(messageText.authorOf(message({ id: 'human:bob', kind: 'human', installation: null }), names), 'Bob (human:bob)')
    assert.strictEqual(messageText.authorOf(message({ id: 'human:bob', kind: 'human', installation: null })), 'human:bob')
  })

  it('leaves the loop’s step stamp out of a line, because it is metadata and not something the agent said', () => {
    const stamp: Message['parts'][number] = { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 1, promptThrough: 1 } }
    const stamped: Message = { ...message(defaultAgent), parts: [stamp, { _tag: 'Text', text: 'Counted.' }] }
    assert.strictEqual(messageText.partText(stamp), '')
    assert.strictEqual(messageText.line(stamped), '1\tagent:default\tCounted.')
    assert.strictEqual(messageText.partText({ _tag: 'Extension', kind: 'agent.reasoning', data: {} }), '[agent.reasoning]', 'other markers stay')
  })

  it('names the line and the timed line', () => {
    const names = new Map([['local', 'Ada Lovelace']])
    assert.strictEqual(messageText.line(message(local), names), '1\tAda Lovelace (human:local)\thello')
    assert.match(messageText.timedLine(message(local), names), /^1970-01-01T00:00:00\.000Z\t1\tAda Lovelace \(human:local\)\thello$/u)
    assert.strictEqual(messageText.line(message(local)), '1\thuman:local\thello')
  })
})

/**
 * A row a person reads is one terminal line: at the 80-cell layout a title gives way while the id in front of it stays
 * whole, and a wide (CJK, emoji) character counts two cells so a nearly-cut row cannot overflow.
 */
describe('message rows fit the 80-cell layout', () => {
  it('measures display cells: a wide character is two, a combining mark none', () => {
    assert.strictEqual(messageText.cellWidth('abc'), 3)
    assert.strictEqual(messageText.cellWidth('日本語'), 6)
    assert.strictEqual(messageText.cellWidth('e\u0301'), 1, 'a combining accent adds no cell of its own')
    assert.strictEqual(messageText.cellWidth('🙂'), 2)
  })

  it('cuts prose to the cell budget without splitting a character, and says it cut', () => {
    const long = '日本語のとても長い説明🙂'.repeat(20)
    const fitted = messageText.fitCells(long, 80)
    assert.isAtMost(messageText.cellWidth(fitted), 80)
    assert.isTrue(fitted.endsWith('…'), fitted)
    assert.notMatch(fitted, /[\uD800-\uDBFF]/u, 'never half of a surrogate pair')
    assert.strictEqual(messageText.fitCells('short', 80), 'short', 'a row that fits is not touched')
    assert.strictEqual(messageText.fitCells('日本語', 0), '', 'no room, nothing printed')
  })

  it('prints what a person wrote whole, and keeps a title to the layout width', () => {
    const long: Message = { ...message(local), parts: [{ _tag: 'Text', text: '日本語'.repeat(60) }] }
    // What someone wrote is content, not a column: the row is printed whole and the terminal wraps it.
    assert.include(messageText.line(long, undefined), '日本語'.repeat(60))
    assert.include(messageText.timedLine(long, undefined), '日本語'.repeat(60))
    assert.strictEqual(messageText.line(message(local), undefined), '1\thuman:local\thello')
    // A title is prose about the row: it gives way to the layout width, the id in front of it does not.
    const id = '12345678-1234-1234-1234-123456789abc'
    const title = messageText.fitCells('日本語'.repeat(20), messageText.narrowColumns - id.length - 1)
    assert.isAtMost(id.length + 1 + messageText.cellWidth(title), messageText.narrowColumns)
    assert.isTrue(title.endsWith('…'), title)
  })
})

/** A real SQLite database in a temp dir: the participants plugin's own storage, never a stub. */
const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'participants.db') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

const alice = human('alice')

describe('author names from participants.resolve', () => {
  it.effect('reads the resolved names of a page off a kernel that loads the plugin', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeParticipantsPlugin()])
      yield* kernel.invoke(participantsSet, { name: 'Ada Lovelace' }).pipe(withInvocation(alice))
      const names = yield* messageText.authorNames(callerOf(kernel), [message({ ...alice.participant, installation: null }), message(librarian)])
      assert.strictEqual(names.get('alice'), 'Ada Lovelace')
      assert.strictEqual(names.get('agent:librarian'), 'librarian', 'the plugin answers a default name for a participant with no row')
    }).pipe(Effect.provide(database)),
  )

  it.effect('splits more than one page, so a thread with 201 authors still resolves', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeParticipantsPlugin()])
      // One `participants.resolve` call takes at most 200 ids: 201 only answers when the page is batched.
      const authors = Array.from({ length: 201 }, (_, index) => message({ id: `agent:preset-${index}`, kind: 'agent' as const, installation: null }, index + 1))
      const names = yield* messageText.authorNames(callerOf(kernel), authors)
      assert.strictEqual(names.size, 201)
    }).pipe(Effect.provide(database)),
  )

  it.effect('answers the empty map when the kernel has no participants plugin, so the labels stay the ones it always printed', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([])
      const names = yield* messageText.authorNames(callerOf(kernel), [message(local)])
      assert.strictEqual(names.size, 0)
    }),
  )

  it.effect('reports every other failure instead of falling back to the ids (rule 4)', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeParticipantsPlugin()])
      const caller = callerOf(kernel)
      // Warm the lazy tables, then make a read fail the way a broken SQLite file does.
      yield* messageText.authorNames(caller, [message(local)])
      const sql = yield* SqlClient.SqlClient
      yield* sql`DROP TABLE participant_profiles`
      yield* sql`CREATE VIEW participant_profiles AS SELECT 1`
      const failed = yield* Effect.result(messageText.authorNames(caller, [message(local)]))
      assert.isTrue(Result.isFailure(failed))
      assert.notStrictEqual(Result.isFailure(failed) ? failed.failure.code : undefined, 'not_found', 'only an unknown operation is the plugin-off case')
    }).pipe(Effect.provide(database)),
  )
})

/**
 * A home inside the package, so the plugin file's bare imports resolve from apps/cli's node_modules; the participants
 * built-in is not wired yet, so this is the only way a CLI test boots a kernel that loads it.
 */
const pluginHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = path.join(import.meta.dirname, '..', '.runtime', `names-${WallClock.randomId()}`)
  yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(home, { recursive: true })))
  yield* fs.makeDirectory(path.join(home, 'plugins'), { recursive: true })
  const project = path.join(home, 'project')
  yield* fs.makeDirectory(project, { recursive: true })
  yield* fs.writeFileString(
    path.join(home, 'plugins', 'participants.plugin.ts'),
    `import { makeParticipantsPlugin } from '../../../../../plugins/participants/src/index.ts'
export default makeParticipantsPlugin()
`,
  )

  return { home, project }
})

const threadWithOneMessage = (home: string, project: string) =>
  Effect.gen(function* () {
    const created = yield* runCliIn({ home, project, args: ['threads', 'new', 'Names in the timeline'] })
    assert.isTrue(created.success, created.output)
    const thread = created.stdout.split('\n')[0] ?? ''
    const sent = yield* runCliIn({ home, project, args: ['threads', 'send', thread, 'two named authors'] })

    assert.isTrue(sent.success, sent.output)
    return thread
  })

describe('threads show author lines', () => {
  // Two CLI boots, the server's own boot and one read over the wire: over 2 s at load 30.
  live(
    'a server that does not serve participants.resolve prints the ids it always printed',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = { NOTRECODE_SECRET_ME: 'me-token' }
        const thread = yield* threadWithOneMessage(dirs.home, dirs.project)
        // The server boots this home's builtins, which do not include the participants plugin yet (chunk C).
        const parity = yield* remoteParity(dirs, { expose: ['@default'], env })
        const shown = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', thread, '--remote-url', parity.url], env })
        assert.isTrue(shown.success, shown.output)
        assert.include(shown.output, 'human:local', 'the refusal of an unserved operation is the plugin-off case, not an error')
        assert.notInclude(shown.output, ' (human:local)')
      }),
    30_000,
  )

  // Four CLI boots in one test, and the plugin host loads a plugin file on each: ~1 s a boot on an idle machine.
  live(
    'a kernel that loads the participants plugin prints the display name next to the kind:id',
    () =>
      Effect.gen(function* () {
        const dirs = yield* pluginHome
        const thread = yield* threadWithOneMessage(dirs.home, dirs.project)
        const named = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['participants', 'set', '--name', 'Ada Lovelace'] })
        assert.isTrue(named.success, named.output)
        const shown = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', thread] })
        assert.isTrue(shown.success, shown.output)
        assert.include(shown.output, 'Ada Lovelace (human:local)')
        // Recorded because the plugin is loaded here only: it is the evidence a named author line exists.
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'threads-show-names',
          command: 'notre threads show <thread>',
          text: shown.output,
          replace: [
            [thread, '<thread>'],
            [dirs.home, '<home>'],
          ],
        })
      }),
    20_000,
  )

  // Three CLI boots, ~1 s each: the default 2 s timeout covers one boot, not three.
  live(
    'a kernel without the plugin prints the ids the commands always printed',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const thread = yield* threadWithOneMessage(dirs.home, dirs.project)
        const shown = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', thread] })
        assert.isTrue(shown.success, shown.output)
        assert.include(shown.output, 'human:local')
        assert.notInclude(shown.output, ' (human:local)')
      }),
    15_000,
  )
})
