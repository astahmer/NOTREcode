import { contribute } from '@notrecode/kernel/contribution'
import { invoke } from '@notrecode/kernel/kernel-service'
import { defineOperation, PlainOptIn } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'

class NoteNotFound extends Schema.TaggedError<NoteNotFound>()('NoteNotFound', { id: Schema.String, hint: Schema.String }) {}
class Bare extends Schema.TaggedError<Bare>()('Bare', { id: Schema.String }) {}

const Note = Schema.Struct({ id: Schema.String, text: Schema.String })

const notesList = defineOperation({
  id: 'notes.list',
  kind: 'query',
  description: 'Every note.',
  input: Schema.Struct({}),
  output: Schema.Array(Note),
})

const notesAdd = defineOperation({
  id: 'notes.add',
  kind: 'mutation',
  description: 'Adds a note. Runs only when the user asked.',
  input: Schema.Struct({ text: Schema.String }),
  output: Note,
})

const notesRemove = defineOperation({
  id: 'notes.remove',
  kind: 'mutation',
  description: 'Removes a note. Destructive: requires confirm: true. Runs only when the user asked.',
  input: Schema.Struct({ id: Schema.String, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ removed: Schema.Boolean }),
  error: NoteNotFound,
})

/** A conforming plugin: every check passes. */
export const goodPlugin = definePlugin({
  id: 'notes',
  version: '1.0.0',
  operations: [notesList, notesAdd, notesRemove],
  setup: Effect.sync(() => {
    const notes: Array<typeof Note.Type> = []
    return [
      contribute(notesList).impl({ name: 'memory', run: () => Effect.succeed([...notes]) }),
      contribute(notesAdd).impl({
        name: 'memory',
        run: input =>
          Effect.sync(() => {
            const note = { id: String(notes.length + 1), text: input.text }
            notes.push(note)
            return note
          }),
      }),
      contribute(notesRemove).impl({
        name: 'memory',
        run: input => {
          const index = notes.findIndex(note => note.id === input.id)
          if (index === -1) return Effect.fail(new NoteNotFound({ id: input.id, hint: 'List the notes with notes.list and pass one of their ids.' }))
          notes.splice(index, 1)
          return Effect.succeed({ removed: true })
        },
      }),
      exposeTools({
        name: 'notes',
        entries: [
          { _tag: 'Tool', operation: 'notes.list' },
          { _tag: 'Tool', operation: 'notes.add' },
          { _tag: 'Tool', operation: 'notes.remove', destructive: true },
        ],
      }),
    ]
  }),
})

const silentWrite = defineOperation({ id: 'bad.write', kind: 'mutation', description: 'Writes something.', input: Schema.Struct({}), output: Schema.Void })
const wipe = defineOperation({
  id: 'bad.wipe',
  kind: 'mutation',
  description: 'Wipes. Runs only when the user asked.',
  input: Schema.Struct({}),
  output: Schema.Void,
})
const hintless = defineOperation({ id: 'bad.find', kind: 'query', description: 'Finds.', input: Schema.Struct({}), output: Schema.Void, error: Bare })
const unclassified = defineOperation({ id: 'bad.hidden', kind: 'query', description: 'Nobody exposes it.', input: Schema.Struct({}), output: Schema.Void })
const unserializable = defineOperation({
  id: 'bad.opaque',
  kind: 'query',
  description: 'Takes a value with no JSON form.',
  input: Schema.declare((value: unknown): value is symbol => typeof value === 'symbol'),
  output: Schema.Void,
})

/** One operation per contract check, each breaking exactly that check. */
export const badContractsPlugin = definePlugin({
  id: 'bad',
  version: '1.0.0',
  operations: [silentWrite, wipe, hintless, unclassified, unserializable],
  setup: Effect.succeed([
    contribute(silentWrite).impl({ name: 'noop', run: () => Effect.void }),
    contribute(wipe).impl({ name: 'noop', run: () => Effect.void }),
    contribute(hintless).impl({ name: 'noop', run: () => Effect.void }),
    contribute(unclassified).impl({ name: 'noop', run: () => Effect.void }),
    contribute(unserializable).impl({ name: 'noop', run: () => Effect.void }),
    exposeTools({
      name: 'bad',
      entries: [
        { _tag: 'Tool', operation: 'bad.write' },
        { _tag: 'Tool', operation: 'bad.wipe', destructive: true },
        { _tag: 'Tool', operation: 'bad.find' },
        { _tag: 'Internal', operation: 'bad.opaque', reason: 'fixture' },
      ],
    }),
  ]),
})

/**
 * A third-party plugin written before M72 (D170): its destructive opt-in is a `true`-only field under another name, not
 * declared `ConfirmOptIn`. It is still an explicit opt-in nobody sets by leaving a field out, so it passes with a warning
 * that `--yes` no longer sets it; a declared plain opt-in (`unredacted`) is no confirmation, so `legacy.ship` fails.
 */
const legacyPurge = defineOperation({
  id: 'legacy.purge',
  kind: 'mutation',
  description: 'Purges the cache; without `apply: true` it only previews. Runs only when the user asked.',
  input: Schema.Struct({ apply: Schema.optionalKey(Schema.Literal(true)) }),
  output: Schema.Void,
})
const legacyShip = defineOperation({
  id: 'legacy.ship',
  kind: 'mutation',
  description: 'Ships the archive away. Runs only when the user asked.',
  input: Schema.Struct({ unredacted: Schema.optionalKey(PlainOptIn) }),
  output: Schema.Void,
})

export const legacyOptInPlugin = definePlugin({
  id: 'legacy',
  version: '1.0.0',
  operations: [legacyPurge, legacyShip],
  setup: Effect.succeed([
    contribute(legacyPurge).impl({ name: 'noop', run: () => Effect.void }),
    contribute(legacyShip).impl({ name: 'noop', run: () => Effect.void }),
    exposeTools({
      name: 'legacy',
      entries: [
        { _tag: 'Tool', operation: 'legacy.purge', destructive: true },
        { _tag: 'Tool', operation: 'legacy.ship', destructive: true },
      ],
    }),
  ]),
})

const ping = defineOperation({ id: 'flaky.ping', kind: 'query', description: 'Pings.', input: Schema.Struct({}), output: Schema.String })

/** Keeps a registry outside its setup: the second load collides with what the first left behind. */
const registered = new Set<string>()
export const reloadUnsafePlugin = definePlugin({
  id: 'flaky',
  version: '1.0.0',
  operations: [ping],
  setup: Effect.gen(function* () {
    if (registered.has('flaky')) return yield* Effect.fail(new Error('flaky is already registered'))

    registered.add('flaky')
    return [
      contribute(ping).impl({ name: 'ping', run: () => Effect.succeed('pong') }),
      exposeTools({ name: 'flaky', entries: [{ _tag: 'Tool', operation: 'flaky.ping' }] }),
    ]
  }),
})

const needs = defineOperation({ id: 'needy.count', kind: 'query', description: 'Counts the notes.', input: Schema.Struct({}), output: Schema.Number })

/** Calls `notes.list` from its implementation: it works only when the notes plugin is loaded beside it. */
export const needsNotesPlugin = definePlugin({
  id: 'needy',
  version: '1.0.0',
  operations: [needs],
  setup: Effect.succeed([
    contribute(needs).impl({ name: 'count', run: () => Effect.map(invoke(notesList, {}), notes => notes.length) }),
    exposeTools({ name: 'needy', entries: [{ _tag: 'Tool', operation: 'needy.count' }] }),
  ]),
})
