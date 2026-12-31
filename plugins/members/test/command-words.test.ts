import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { agentOf, alice, bob, boot, type Calls, carol, dave, decodeId, guest, job, root, scene, sceneWith } from './thread-scene.ts'

/**
 * What a trigger with a command says outside its own rows: a thread's clean-up names it, and a wake that was given no
 * message writes one. Both hold to who may know the command.
 */
const command = 'test -f /tmp/hall'
const long = `${command} --lines ${'x'.repeat(120)}`
const watch = { type: 'poll', config: { command, every: '2h' } }
const decodeCreated = Schema.decodeUnknownEffect(Schema.Struct({ trigger: Schema.Struct({ id: Schema.String }) }))
const Rows = Schema.Struct({ items: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, detail: Schema.optionalKey(Schema.String) })) })
const decodeRows = Schema.decodeUnknownEffect(Rows)

/** Everyone who may be told of the clean-up of a thread, and whether they may approve there. */
const people = [
  ['owner', root, true],
  ['creator', alice, true],
  ['member', dave, true],
  ['agent of a member', agentOf(dave), true],
  ['job for nobody', job, true],
  ['viewer', bob, false],
  ['agent of a viewer', agentOf(bob), false],
  ['no organization', carol, false],
  ['guest', guest, false],
] as const

describe('the clean-up of a thread', () => {
  it.live('names the command of a trigger to who may approve in its thread, and everyone else reads the rest of the row', () =>
    boot(
      Effect.gen(function* () {
        const { read, said, shared } = yield* scene
        const wake = (on: string, target: string) =>
          read(alice, 'wake.me', { threadId: shared.id, on, target, every: '2h' }).pipe(
            Effect.flatMap(decodeCreated),
            Effect.map(({ trigger }) => trigger.id),
          )
        const poll = yield* wake('poll', command)
        const script = yield* wake('script', long)
        const { id: named } = yield* read(root, 'triggers.create', {
          name: `Is ${command} true`,
          source: watch,
          action: { _tag: 'Steps', steps: [{ _tag: 'Wake', threadId: shared.id, message: `Look at ${command}` }] },
        }).pipe(Effect.flatMap(decodeId))
        yield* read({ ...agentOf(alice), scope: { thread: shared.id } }, 'leftovers.declare', {
          kind: 'trigger',
          key: poll,
          title: 'Stop the watch',
          detail: `Turns off ${command}`,
        })
        const thread = shared.id
        const ids = [`owned:trigger/${poll}`, `trigger:${script}`, `trigger:${named}`]
        yield* read(root, 'leftovers.list', { thread, refresh: true })
        for (const [name, who, whole] of people)
          for (const [operation, input] of [
            ['leftovers.list', { thread }],
            ['leftovers.known', { thread }],
            ['leftovers.preview', { action: 'remove', ids, thread }],
          ] as const) {
            const answer = yield* said(who, operation, input)
            const asked = `${name}: ${operation} ${answer}`
            assert.strictEqual(answer.includes('hall'), whole, asked)
            // A trigger that runs none is named as before.
            if (answer.startsWith('{') && operation !== 'leftovers.preview') assert.include(answer, 'Shared wake', asked)
          }
        const { items } = yield* read(bob, 'leftovers.list', { thread }).pipe(Effect.flatMap(decodeRows))
        assert.strictEqual(items.find(({ id }) => id === `trigger:${script}`)?.detail, `script a command; disable trigger wake ${thread} on script a command`)
      }),
      { also: ['leftovers'] },
    ),
  )
})

const Messages = Schema.Array(Schema.Struct({ parts: Schema.Array(Schema.Json) }))
const decodeMessages = Schema.decodeUnknownEffect(Schema.Struct({ messages: Messages }))
/** The texts and trigger parts the thread now holds, as whoever reads it. */
const wordsIn = (read: Calls['read'], thread: string) =>
  read(root, 'messages.list', { thread }).pipe(
    Effect.flatMap(answer => decodeMessages(Array.isArray(answer) ? { messages: answer } : answer)),
    Effect.map(({ messages }) => JSON.stringify(messages)),
  )
const event = { summary: 'the hall was swept', data: { value: 'swept' } }

describe('a wake that was given no message', () => {
  const fired = ({ read }: Calls, threadId: string, action: { readonly [field: string]: Schema.Json } = {}, source: Schema.Json = watch) =>
    Effect.gen(function* () {
      const { id } = yield* read(root, 'triggers.create', {
        name: `Is ${command} true`,
        enabled: false,
        source,
        action: { _tag: 'Wake', threadId, ...action },
      }).pipe(Effect.flatMap(decodeId))
      yield* read(root, 'triggers.runNow', { id, ...event })

      return id
    })

  it.live('says that a command woke the thread, and where whoever may approve there reads what it printed', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const { read, said, shared } = made
        const id = yield* fired(made, shared.id)
        const words = yield* wordsIn(read, shared.id)
        assert.include(words, `Woken by trigger \\"Is a command true\\": what its command said is in triggers.history (id ${id})`)
        assert.include(words, '"triggerId"')
        for (const hidden of ['hall', 'swept']) assert.notInclude(words, hidden)
        assert.include(yield* said(dave, 'triggers.history', { id }), 'swept')
        assert.notInclude(yield* said(bob, 'triggers.history', { id }), 'swept')
        // Queued, and in a thread of its own.
        yield* fired(made, shared.id, { queue: true })
        yield* fired(made, shared.id, { context: 'fresh' })
        for (const [operation, input] of [
          ['agent.queue.list', { threadId: shared.id }],
          ['threads.list', {}],
          ['messages.list', { thread: shared.id }],
        ] as const)
          assert.notInclude(yield* said(root, operation, input), 'hall', operation)
        assert.include(yield* said(root, 'threads.list', {}), 'Scheduled run of Is a command true')
      }),
    ),
  )

  it.live('keeps the message its author wrote, and what a source that runs nothing saw', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const { read, shared, secret } = made
        yield* fired(made, shared.id, { message: 'It said {{event.data.value}}' })
        assert.include(yield* wordsIn(read, shared.id), 'It said swept')
        yield* fired(made, secret.id, {}, { type: 'timer', config: { every: '24h' } })
        assert.include(yield* wordsIn(read, secret.id), 'the hall was swept')
      }),
    ),
  )

  it.live('says it whole where there is no organization', () =>
    boot(
      Effect.gen(function* () {
        const { prepared } = yield* sceneWith((made, { shared }) => Effect.andThen(fired(made, shared.id), wordsIn(made.read, shared.id)))
        assert.include(prepared, `Woken by trigger \\"Is ${command} true\\": the hall was swept`)
        assert.include(prepared, '"value":"swept"')
      }),
    ),
  )
})
