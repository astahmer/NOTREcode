import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { threadsShare, threadsUnshare } from '@notrecode/members/contracts'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Schema } from 'effect'
import { agentOf, alice, bob, boot, carol, dave, decodeId, guest, job, root, scene } from './thread-scene.ts'

/**
 * A watch runs a command: what the command is and what it printed is shown to who may approve in the threads the trigger
 * names, and everyone else who reads the trigger is told that a command is there.
 */
const Row = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  enabled: Schema.Boolean,
  fires: Schema.Number,
  lastFiredAt: Schema.NullOr(Schema.Number),
  source: Schema.Struct({ type: Schema.String, config: Schema.Record(Schema.String, Schema.Json) }),
})
/** What a change may touch, as the owner reads it. */
const decodeChanged = Schema.decodeUnknownEffect(
  Schema.Struct({ name: Schema.String, enabled: Schema.Boolean, once: Schema.Boolean, source: Schema.Json, action: Schema.Json }),
)
const decodeRow = Schema.decodeUnknownEffect(Row)
const decodeCreated = Schema.decodeUnknownEffect(Schema.Struct({ trigger: Schema.Struct({ id: Schema.String }) }))
const decodeFires = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ outcome: Schema.String, reason: Schema.String, event: Schema.Struct({ summary: Schema.String }) })),
)
const command = 'test -f /tmp/hall'
const words = ['hall', 'swept']
const people = [
  ['owner', root, true],
  ['creator', alice, true],
  ['member', dave, true],
  ['agent of a member', agentOf(dave), true],
  ['job for nobody', job, true],
  ['viewer', bob, false],
  ['agent of a viewer', agentOf(bob), false],
  ['guest', guest, false],
] as const

describe('the command a trigger runs', () => {
  it.live('is shown to whoever may approve in its thread, and everyone else reads the rest of the row', () =>
    boot(
      Effect.gen(function* () {
        const { read, said, shared } = yield* scene
        const { trigger: poll } = yield* read(alice, 'wake.me', { threadId: shared.id, on: 'poll', target: command, every: '2h' }).pipe(
          Effect.flatMap(decodeCreated),
        )
        const { trigger: script } = yield* read(alice, 'wake.me', { threadId: shared.id, on: 'script', target: `${command} --lines ${'x'.repeat(120)}` }).pipe(
          Effect.flatMap(decodeCreated),
        )
        const { id: named } = yield* read(root, 'triggers.create', {
          name: `Is ${command} true`,
          enabled: false,
          source: { type: 'poll', config: { command, every: '2h' } },
          action: { _tag: 'Wake', threadId: shared.id, message: 'Look again' },
        }).pipe(Effect.flatMap(decodeId))
        for (const id of [poll.id, script.id, named]) {
          yield* read(root, 'triggers.disable', { id })
          yield* read(root, 'triggers.runNow', { id, dryRun: true, summary: `${command} changed`, data: { value: 'swept' } })
        }
        for (const [name, who, whole] of people)
          for (const [operation, input] of [
            ['triggers.list', {}],
            ['triggers.list', { threadId: shared.id }],
            ['triggers.history', {}],
            ...[poll.id, script.id, named].flatMap(
              id =>
                [
                  ['triggers.get', { id }],
                  ['triggers.history', { id }],
                ] as const,
            ),
          ] as const) {
            const answer = yield* said(who, operation, input)
            const asked = `${name}: ${operation} ${JSON.stringify(input)}`
            assert.isTrue(answer.startsWith('[') || answer.startsWith('{'), `${asked} ${answer}`)
            assert.strictEqual(
              words.some(word => answer.includes(word)),
              whole,
              asked,
            )
          }
        // The rest of the row stays, and says that there is a command.
        const row = yield* read(bob, 'triggers.get', { id: poll.id }).pipe(Effect.flatMap(decodeRow))
        assert.deepStrictEqual(row, {
          id: poll.id,
          name: `wake ${shared.id} on poll a command`,
          title: 'Wake this thread',
          summary: 'poll a command every 2 hours',
          enabled: false,
          fires: 0,
          lastFiredAt: null,
          source: { type: 'poll', config: { command: '[redacted:arguments]', every: '2h' } },
        })
        const other = yield* read(bob, 'triggers.get', { id: named }).pipe(Effect.flatMap(decodeRow))
        assert.deepStrictEqual([other.name, other.title], ['Is a command true', 'Look again'])
        const fires = yield* read(bob, 'triggers.history', { id: poll.id }).pipe(Effect.flatMap(decodeFires))
        assert.deepStrictEqual(fires, [
          {
            outcome: 'dryRun',
            reason: 'this trigger runs a command: whoever may approve in its thread sees why',
            event: { summary: 'a command' },
          },
        ])
        // A trigger that runs none is shown as before.
        assert.include(yield* said(bob, 'triggers.get', { id: shared.trigger }), 'Shared wake')
        assert.include(yield* said(bob, 'triggers.history', { id: shared.trigger }), 'Shared fire')
      }),
    ),
  )

  it.live('is hidden in whatever field it is, as it is held to be one when the trigger is set up', () =>
    boot(
      Effect.gen(function* () {
        const { read, said, shared } = yield* scene
        const wake = { _tag: 'Wake', threadId: shared.id, message: 'Look again' }
        const daily = { type: 'timer', config: { every: '24h' } }
        const steps = (operation: string, input: Schema.Json) => ({ _tag: 'Steps', steps: [wake, { _tag: 'Invoke', operation, input }] })
        const runs: ReadonlyArray<readonly [string, Schema.Json, Schema.Json]> = [
          ['gh', { type: 'github.pr', config: { repo: 'a/b', number: 1, gh: '/tmp/hall' } }, wake],
          ['executable', { type: 'vcs.ref', config: { ref: 'main', executable: '/tmp/hall' } }, wake],
          ['code', daily, steps('codemode.run', { code: "return 'hall'" })],
          ['text', daily, steps('terminal.run', { thread: shared.id, text: command })],
          ['data', daily, steps('processes.input', { name: 'dev', data: `${command}\r` })],
          ['nested', daily, steps('tools.call', { operation: 'terminal.run', input: { thread: shared.id, text: command } })],
        ]
        for (const [field, source, action] of runs) {
          const { id } = yield* read(root, 'triggers.create', { name: `Runs ${field}`, enabled: false, source, action }).pipe(Effect.flatMap(decodeId))
          yield* read(root, 'triggers.runNow', { id, dryRun: true, summary: 'the hall changed', data: { value: 'swept' } })
          for (const [name, who, whole] of people)
            for (const [operation, input] of [
              ['triggers.get', { id }],
              ['triggers.list', { threadId: shared.id }],
              ['triggers.history', { id }],
            ] as const) {
              const answer = yield* said(who, operation, input)
              const asked = `${name}: ${operation} ${field}`
              assert.include(answer, id, asked)
              assert.strictEqual(
                words.some(word => answer.includes(word)),
                whole,
                asked,
              )
            }
          // What it is and whose thread it wakes stay readable.
          const row = yield* said(bob, 'triggers.get', { id })
          for (const kept of [`Runs ${field}`, shared.id, 'Look again', '[redacted:arguments]']) assert.include(row, kept, field)
          yield* read(root, 'triggers.remove', { id, confirm: true })
        }
      }),
    ),
  )

  it.live('is shown to who may approve in every thread the trigger names; one that names none, to an admin', () =>
    boot(
      Effect.gen(function* () {
        const { kernel, read, said, shared } = yield* scene
        const { id: own } = yield* kernel.invoke(threadsCreate, { title: 'Own' }).pipe(withInvocation(alice))
        yield* kernel.invoke(threadsUnshare, { thread: own }).pipe(withInvocation(alice))
        yield* kernel.invoke(threadsShare, { thread: own, with: 'dave', rights: ['read'] }).pipe(withInvocation(alice))
        const watch = { type: 'poll', config: { command, every: '2h' } }
        const make = (name: string, action: Schema.Json) =>
          read(root, 'triggers.create', { name, enabled: false, source: watch, action }).pipe(
            Effect.flatMap(decodeId),
            Effect.map(({ id }) => id),
          )
        const wake = (threadId: string) => ({ _tag: 'Wake', threadId, message: 'Look again' })
        const both = yield* make('Both', { _tag: 'Steps', steps: [wake(shared.id), wake(own)] })
        const none = yield* make('None', { _tag: 'Invoke', operation: 'threads.list', input: {} })
        const sees = (who: Invocation, id: string) =>
          Effect.map(said(who, 'triggers.get', { id }), answer => (answer.includes(id) ? answer.includes('hall') : answer))
        assert.deepStrictEqual(yield* Effect.forEach([root, alice, job, dave, agentOf(dave)], who => sees(who, both)), [true, true, true, false, false])
        assert.deepStrictEqual(yield* Effect.forEach([root, job, alice, dave, bob], who => sees(who, none)), [true, true, false, false, false])
        assert.strictEqual(yield* sees(carol, both), 'OperationDenied')
      }),
    ),
  )

  it.live('is not told by changing the trigger to who may steer there and not approve', () =>
    boot(
      Effect.gen(function* () {
        const { kernel, read, said, shared } = yield* scene
        yield* kernel.invoke(threadsShare, { thread: shared.id, with: 'bob', rights: ['read', 'steer'] }).pipe(withInvocation(alice))
        const { trigger } = yield* read(alice, 'wake.me', { threadId: shared.id, on: 'poll', target: command, every: '2h' }).pipe(Effect.flatMap(decodeCreated))
        for (const [operation, input] of [
          ['triggers.disable', { id: trigger.id }],
          ['triggers.update', { id: trigger.id, once: true }],
          ['triggers.runNow', { id: trigger.id, dryRun: true, summary: `${command} changed` }],
          ['triggers.remove', { id: trigger.id, confirm: true }],
        ] as const) {
          const answer = yield* said(bob, operation, input)
          assert.include(answer, trigger.id, operation)
          assert.notInclude(answer, 'hall', operation)
        }
      }),
    ),
  )

  it.live('is moved or replaced only by who may approve in every thread the trigger names', () =>
    boot(
      Effect.gen(function* () {
        const { kernel, read, said, shared } = yield* scene
        const { id: own } = yield* kernel.invoke(threadsCreate, { title: 'Own' }).pipe(withInvocation(alice))
        for (const [thread, rights] of [
          [shared.id, ['read', 'steer']],
          [own, ['read', 'steer', 'approve']],
        ] as const)
          yield* kernel.invoke(threadsShare, { thread, with: 'bob', rights: [...rights] }).pipe(withInvocation(alice))
        const { trigger } = yield* read(alice, 'wake.me', { threadId: shared.id, on: 'poll', target: command, every: '2h' }).pipe(Effect.flatMap(decodeCreated))
        const { id } = trigger
        const stored = read(root, 'triggers.get', { id }).pipe(Effect.flatMap(decodeChanged))
        const before = yield* stored
        const moved = { _tag: 'Wake', threadId: own, message: 'Look again' }
        const { source: seen } = yield* read(bob, 'triggers.get', { id }).pipe(Effect.flatMap(decodeRow))
        const harmless = { type: 'timer', config: { every: '2h' } }
        for (const who of [bob, agentOf(bob)])
          for (const [operation, input] of [
            ['triggers.update', { id, action: moved }],
            ['triggers.update', { id, source: seen }],
            ['triggers.update', { id, source: harmless }],
            ['triggers.update', { id, where: [{ path: 'data.output', op: 'contains', value: 'a' }] }],
            ['triggers.update', { id, dedupKey: '{{event.data.output}}' }],
            ['triggers.create', { id, name: 'Taken', source: seen, action: moved }],
            ['triggers.create', { id, name: 'Taken', source: harmless, action: moved }],
          ] as const) {
            assert.strictEqual(yield* said(who, operation, input), 'OperationDenied', `${operation} ${JSON.stringify(input)}`)
            assert.deepStrictEqual(yield* stored, before)
          }
        const refusal = yield* read(bob, 'triggers.update', { id, action: moved }).pipe(Effect.flip)
        assert.include(JSON.stringify(refusal), 'may approve in every thread it names')
        // What says nothing of the command stays with who may steer.
        assert.include(yield* said(bob, 'triggers.update', { id, name: 'Renamed' }), 'Renamed')
        assert.include(yield* said(bob, 'triggers.disable', { id }), '"enabled":false')
        assert.deepStrictEqual(yield* stored, { ...before, name: 'Renamed', enabled: false })
        // One that runs none is changed as before, by who may steer.
        assert.include(yield* said(bob, 'triggers.update', { id: shared.trigger, action: moved }), own)
        // Its creator changes both.
        const next = { type: 'poll', config: { command: 'test -f /tmp/attic', every: '3h' } }
        assert.include(yield* said(alice, 'triggers.update', { id, source: next }), 'attic')
        assert.include(yield* said(alice, 'triggers.update', { id, action: moved }), own)
        // One that names no thread is an admin's, and a job for nobody changes it as before.
        const none = { name: 'None', enabled: false, source: next, action: { _tag: 'Invoke', operation: 'threads.list', input: {} } }
        const { id: wide } = yield* read(root, 'triggers.create', none).pipe(Effect.flatMap(decodeId))
        assert.strictEqual(yield* said(alice, 'triggers.update', { id: wide, action: moved }), 'OperationDenied')
        assert.include(yield* said(job, 'triggers.update', { id: wide, source: harmless }), '"timer"')
      }),
    ),
  )

  it.live('is set up by who may approve in every thread the trigger names, and by an admin when it names none', () =>
    boot(
      Effect.gen(function* () {
        const { kernel, read, said, shared } = yield* scene
        yield* kernel.invoke(threadsShare, { thread: shared.id, with: 'bob', rights: ['read', 'steer'] }).pipe(withInvocation(alice))
        const wake = { _tag: 'Wake', threadId: shared.id, message: 'Look again' }
        const listing = { _tag: 'Invoke', operation: 'threads.list', input: {} }
        const daily = { type: 'timer', config: { every: '24h' } }
        const poll = { type: 'poll', config: { command, every: '2h' } }
        const made = (source: Schema.Json, action: Schema.Json) => ['triggers.create', { name: 'New', enabled: false, source, action }] as const
        const { id: plain } = yield* read(root, 'triggers.create', { name: 'Plain', enabled: false, source: daily, action: wake }).pipe(
          Effect.flatMap(decodeId),
        )
        const count = Effect.map(read(root, 'triggers.list', {}), rows => (Array.isArray(rows) ? rows.length : -1))
        const stored = read(root, 'triggers.get', { id: plain }).pipe(Effect.flatMap(decodeChanged))
        const before = [yield* count, yield* stored]
        const holding: ReadonlyArray<readonly [string, Schema.Json]> = [
          ['wake.me', { threadId: shared.id, on: 'poll', target: command, every: '2h' }],
          ['wake.me', { threadId: shared.id, on: 'script', target: command }],
          made(poll, wake),
          made({ type: 'script', config: { command } }, wake),
          made({ type: 'vcs', config: { ref: 'main', executable: '/tmp/hall' } }, wake),
          made({ type: 'github.pr', config: { repo: 'a/b', number: 1, gh: '/tmp/hall' } }, wake),
          made(daily, { _tag: 'Steps', steps: [wake, { _tag: 'Invoke', operation: 'shell.run', input: { command } }] }),
          made(daily, { _tag: 'Steps', steps: [wake, { _tag: 'Invoke', operation: 'tools.call', input: { operation: 'codemode.run', input: {} } }] }),
          ['triggers.update', { id: plain, source: poll }],
        ]
        // An agent's action that nobody can approve when it fires is refused for that as well, in either guard's words.
        const watching = holding.filter(([, input]) => !JSON.stringify(input).includes('"Invoke"'))
        for (const [who, calls] of [
          [bob, holding],
          [agentOf(bob), watching],
        ] as const)
          for (const [operation, input] of calls) {
            const asked = `${operation} ${JSON.stringify(input)}`
            assert.include(JSON.stringify(yield* Effect.flip(read(who, operation, input))), 'may approve in every thread it names sets it up', asked)
          }
        for (const who of [agentOf(bob), guest, carol])
          for (const [operation, input] of holding)
            assert.strictEqual(yield* said(who, operation, input), 'OperationDenied', `${operation} ${JSON.stringify(input)}`)
        assert.deepStrictEqual([yield* count, yield* stored], before, 'nothing was made or changed')
        // What runs no command stays with who may steer.
        assert.include(yield* said(bob, 'wake.me', { threadId: shared.id, on: 'timer', every: '2h', message: 'again' }), shared.id)
        assert.include(yield* said(bob, ...made(daily, wake)), shared.id)
        // Whoever may approve there sets it up, and so does an owner.
        for (const who of [alice, dave, root]) assert.include(yield* said(who, ...made(poll, wake)), 'hall')
        // Their agent may be asked first, as for running the command; the right does not refuse it.
        assert.notStrictEqual(yield* said(agentOf(dave), ...made(poll, wake)), 'OperationDenied')
        assert.include(yield* said(dave, 'triggers.update', { id: plain, source: poll }), 'hall')
        // One that names no thread is an admin's, and this right does not hold a job for nobody.
        assert.strictEqual(yield* said(dave, ...made(poll, listing)), 'OperationDenied')
        assert.include(yield* said(root, ...made(poll, listing)), 'hall')
        assert.notStrictEqual(yield* said(job, ...made(poll, listing)), 'OperationDenied')
      }),
    ),
  )

  it.live('is run by firing or switching on the trigger only for who may approve in every thread it names', () =>
    boot(
      Effect.gen(function* () {
        const { kernel, read, said, shared } = yield* scene
        yield* kernel.invoke(threadsShare, { thread: shared.id, with: 'bob', rights: ['read', 'steer'] }).pipe(withInvocation(alice))
        const wake = { _tag: 'Wake', threadId: shared.id, message: 'Look again' }
        const daily = { type: 'timer', config: { every: '24h' } }
        const poll = { type: 'poll', config: { command, every: '2h' } }
        const make = (source: Schema.Json, action: Schema.Json) =>
          read(root, 'triggers.create', { name: 'Stored', enabled: false, source, action }).pipe(
            Effect.flatMap(decodeId),
            Effect.map(({ id }) => id),
          )
        const steps = (operation: string, input: Schema.Json) => ({ _tag: 'Steps', steps: [wake, { _tag: 'Invoke', operation, input }] })
        const templated = yield* make(daily, steps('shell.run', { command: 'echo {{event.data.due}}' }))
        const acting = [
          templated,
          yield* make(daily, steps('codemode.run', { code: 'return 1' })),
          yield* make(daily, steps('tools.call', { operation: '{{event.data.due}}', input: {} })),
          yield* make(daily, steps('tools.call', '{{event.data}}')),
          // It opens a shell, types into one or starts a program, under whatever field its text is in.
          yield* make(daily, steps('terminal.run', { thread: shared.id, text: command })),
          yield* make(daily, steps('terminal.input', { name: `terminal:${shared.id}:one`, data: `${command}\r` })),
          yield* make(daily, steps('terminal.open', { thread: shared.id, size: { cols: 80, rows: 24 } })),
          yield* make(daily, steps('processes.input', { name: 'dev', data: `${command}\r` })),
          yield* make(daily, steps('processes.restart', { name: 'dev' })),
          yield* make(daily, steps('envelopes.invoke', { operationId: 'terminal.run', input: { thread: shared.id, text: command } })),
          yield* make(daily, steps('tools.call', { operation: 'terminal.run', input: { thread: shared.id, text: command } })),
          // It has another trigger do it, or starts a run of a kind that does.
          yield* make(daily, steps('triggers.runNow', { id: templated, data: '{{event.data}}' })),
          yield* make(daily, steps('triggers.enable', { id: templated })),
          yield* make(daily, steps('runs.start', { kind: '{{event.data.due}}', input: '{{event.data}}' })),
          yield* make(daily, { _tag: 'Steps', steps: [wake, { _tag: 'StartRun', kind: 'federation.spread', input: '{{event.data}}' }] }),
        ]
        const watching = yield* make(poll, wake)
        const plain = yield* make(daily, wake)
        const stored = (id: string) => read(root, 'triggers.get', { id }).pipe(Effect.flatMap(decodeChanged))
        const fires = (id: string) => Effect.map(read(root, 'triggers.history', { id }).pipe(Effect.flatMap(decodeFires)), rows => rows.length)
        const data = { due: 'swept', operation: 'shell.run', input: { command } }
        for (const who of [bob, agentOf(bob)]) {
          for (const id of acting) {
            for (const [operation, input] of [
              ['triggers.runNow', { id, data }],
              ['triggers.enable', { id }],
              ['triggers.update', { id, where: [{ path: 'data.due', op: 'contains', value: 'a' }] }],
              ['triggers.update', { id, dedupKey: '{{event.data.due}}' }],
              ['triggers.update', { id, action: wake }],
            ] as const)
              assert.include(JSON.stringify(yield* Effect.flip(read(who, operation, input))), 'may approve in every thread it names', `${operation} ${id}`)
            assert.strictEqual((yield* stored(id)).enabled, false)
            assert.strictEqual(yield* fires(id), 0, 'nothing fired')
          }
          assert.strictEqual(yield* said(who, 'triggers.enable', { id: watching }), 'OperationDenied')
        }
        // A dry run fills nothing in, and a fire does not run what the source runs.
        for (const who of [bob, agentOf(bob)]) {
          const dry = yield* said(who, 'triggers.runNow', { id: templated, data, summary: 'swept', dryRun: true })
          assert.include(dry, '"dryRun"')
          assert.notInclude(dry, 'swept')
        }
        assert.include(yield* said(bob, 'triggers.runNow', { id: watching, data }), watching)
        assert.include(yield* said(bob, 'triggers.enable', { id: plain }), '"enabled":true')
        // Whoever may approve there switches it on, and whoever may steer still switches it off.
        for (const id of [...acting, watching]) {
          assert.include(yield* said(dave, 'triggers.enable', { id }), '"enabled":true')
          assert.include(yield* said(bob, 'triggers.disable', { id }), '"enabled":false')
        }
        for (const who of [dave, alice, root]) assert.notStrictEqual(yield* said(who, 'triggers.runNow', { id: watching, data }), 'OperationDenied')
        // One that names no thread is an admin's, and a job for nobody goes on.
        const none = yield* make(daily, { _tag: 'Invoke', operation: 'shell.run', input: { command } })
        for (const operation of ['triggers.enable', 'triggers.runNow']) assert.strictEqual(yield* said(dave, operation, { id: none }), 'OperationDenied')
        for (const who of [root, job]) assert.include(yield* said(who, 'triggers.enable', { id: none }), '"enabled":true')
      }),
    ),
  )
})
