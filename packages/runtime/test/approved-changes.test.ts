import { assert, describe, it } from '@effect/vitest'
import { type ApprovalGrant, makeApprovalIssuer, withApproval } from '@notrecode/kernel/approval'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { ApprovedChanges, type ChangeRequest } from '@notrecode/runtime-contracts/approved-changes'
import { ConfigStoreFailure, type JsonObject } from '@notrecode/runtime-contracts/services'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Layer, Option, Ref, Schema, type Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { approvedChangesLayer } from '../src/approved-changes.ts'
import { ConfigStores } from '../src/config-store.ts'
import { PersonSettings } from '../src/person-settings.ts'
import { platform } from './harness.ts'

/**
 * What a person's yes lets happen: the one change they were shown, once. The settings here are a lamp's colour and
 * brightness, both changed by a person alone, in a real store behind the guard every plugin writes through.
 */
const target = { scope: 'installation' } as const
const lampOf = (config: JsonObject): JsonObject => ({ plugins: { builtin: { lamp: { config } } } })

const lampRead = defineOperation({ id: 'lamp.read', kind: 'query', input: Schema.Struct({}), output: Schema.Struct({ value: Schema.Json }) })
const lampWrite = defineOperation({
  id: 'lamp.write',
  kind: 'mutation',
  input: Schema.Struct({ color: Schema.String, brightness: Schema.optionalKey(Schema.Int) }),
  output: Schema.Struct({}),
  error: ConfigStoreFailure,
})
/** Turns the lamp blue, then fails before the brightness: a change that is made in part. */
const lampHalf = defineOperation({
  id: 'lamp.half',
  kind: 'mutation',
  input: Schema.Struct({ color: Schema.String }),
  output: Schema.Struct({}),
  error: ConfigStoreFailure,
})

interface Lamp {
  readonly changes: ApprovedChanges['Service']
  readonly kernel: Kernel['Service']
  readonly color: Effect.Effect<Schema.Json>
  /** Asks for the lamp to be blue as an agent, and answers the kept request with what mints a yes to it. */
  readonly asked: (request?: Partial<ChangeRequest>) => Effect.Effect<{ readonly id: string; readonly yes: (person?: boolean) => ApprovalGrant }, unknown>
}

const diskFull = new ConfigStoreFailure({ location: 'lamp', message: 'the disk is full.', hint: 'Free some space.' })

const agentCalls = withInvocation(agent('agent:default', { onBehalfOf: human('local').participant, scope: { thread: 'thread-1' }, correlationId: 'agent' }))
const personCalls = withInvocation(human('local'))

const blue: ChangeRequest = {
  operationId: 'lamp.set',
  input: { color: 'blue' },
  change: { title: 'Turn the lamp blue', target: 'lamp:color', stamp: 'red', rows: [{ label: 'Colour', now: 'red', after: 'blue' }], notes: [] },
  setting: {
    key: 'lamp.color',
    before: 'red',
    after: 'blue',
    read: { operationId: lampRead.id, input: {} },
    write: { operationId: lampWrite.id, input: { color: 'blue' } },
  },
  undo: { steps: [{ operationId: lampWrite.id, input: { color: 'red' } }], read: { operationId: lampRead.id, input: {} } },
}

const lamp = (name: string, use: (lamp: Lamp) => Effect.Effect<void, unknown, Scope.Scope>) =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const issuer = makeApprovalIssuer()
      const changes = yield* Effect.service(ApprovedChanges).pipe(
        Effect.provide(yield* Layer.build(approvedChangesLayer(issuer).pipe(Layer.provide(SqlitePlatform.node({ filename: ':memory:' }))))),
      )
      const plain = yield* ConfigStores.memory([[target, lampOf({ color: 'red', brightness: 1 })]])
      const store = PersonSettings.guarded({
        store: plain,
        catalog: [{ id: 'lamp', personSettings: ['color', 'brightness'] }],
        project: null,
        requested: undefined,
      })
      const config = Effect.map(Effect.orDie(plain.read(target)), document => {
        const read = Schema.decodeUnknownSync(
          Schema.Struct({
            plugins: Schema.Struct({ builtin: Schema.Struct({ lamp: Schema.Struct({ config: Schema.Record(Schema.String, Schema.Json) }) }) }),
          }),
        )(Option.getOrThrow(document))

        return read.plugins.builtin.lamp.config
      })
      const color = Effect.map(config, ({ color: value }) => value ?? null)
      const kernel = yield* makeKernel(
        [
          definePlugin({
            id: 'lamp',
            version: '1',
            operations: [lampRead, lampWrite, lampHalf],
            setup: Effect.succeed([
              contribute(lampRead).impl({ name: 'read', run: () => Effect.map(color, value => ({ value })) }),
              contribute(lampWrite).impl({
                name: 'write',
                run: input =>
                  Effect.flatMap(config, before =>
                    Effect.as(
                      store.write(
                        target,
                        lampOf({ ...before, color: input.color, ...(input.brightness === undefined ? {} : { brightness: input.brightness }) }),
                      ),
                      {},
                    ),
                  ),
              }),
              contribute(lampHalf).impl({
                name: 'half',
                run: ({ color: half }) =>
                  Effect.gen(function* () {
                    yield* Effect.orDie(plain.write(target, lampOf({ ...(yield* config), color: half })))

                    return yield* diskFull
                  }),
              }),
            ]),
          }),
        ],
        { approvalIssuer: issuer },
      )
      const asked: Lamp['asked'] = part =>
        Effect.gen(function* () {
          const request = { ...blue, ...part }
          const change = yield* agentCalls(changes.open(request))
          const [id] = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])))(change.stamp)

          return { id, yes: (person = true) => issuer.issue({ operationId: request.operationId, input: request.input, change, by: 'human:local', person }) }
        })
      yield* use({ changes, kernel, color, asked })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

/** The save an agent's call makes under `grant`, and why it did not happen. */
const saves = (options: Pick<Lamp, 'changes' | 'kernel'> & { readonly id: string; readonly grant?: ApprovalGrant }) => {
  const save = agentCalls(Effect.provideService(options.changes.save(options.id), Kernel, options.kernel))
  return options.grant === undefined ? save : withApproval(options.grant)(save)
}
const refusedSave = (options: Parameters<typeof saves>[0]) => Effect.map(Effect.flip(saves(options)), error => error.message)

describe('a change a person said yes to', () => {
  lamp('is made as it was shown, once', ({ changes, kernel, color, asked }) =>
    Effect.gen(function* () {
      const { id, yes } = yield* asked()
      yield* saves({ changes, kernel, id, grant: yes() })
      assert.strictEqual(yield* color, 'blue')
      assert.include(yield* refusedSave({ changes, kernel, id, grant: yes() }), 'already made once')
      const [record] = yield* changes.list
      assert.deepInclude(record, { id, state: 'used', operationId: 'lamp.set', approvedBy: 'human:local', threadId: 'thread-1' })
      assert.deepStrictEqual(record?.askedBy, { id: 'agent:default', kind: 'agent' })
    }),
  )

  lamp('is not made without a yes, nor with one that is not a person\u2019s', ({ changes, kernel, color, asked }) =>
    Effect.gen(function* () {
      const { id, yes } = yield* asked()
      assert.include(yield* refusedSave({ changes, kernel, id }), 'no yes covers')
      assert.include(yield* refusedSave({ changes, kernel, id, grant: { ...yes() } }), 'no yes covers', 'a copied yes counts for nothing')
      assert.include(yield* refusedSave({ changes, kernel, id, grant: yes(false) }), "only a person's yes")
      assert.strictEqual(yield* color, 'red')
      assert.lengthOf(yield* changes.list, 0)
      yield* saves({ changes, kernel, id, grant: yes() })
      assert.strictEqual(yield* color, 'blue', 'a refused try does not use it up')
    }),
  )

  lamp('covers no other request, and no other value', ({ changes, kernel, color, asked }) =>
    Effect.gen(function* () {
      const first = yield* asked()
      const other = yield* asked({ input: { color: 'green' }, setting: { ...blue.setting!, after: 'green' } })
      assert.notStrictEqual(first.id, other.id)
      assert.include(yield* refusedSave({ changes, kernel, id: other.id, grant: first.yes() }), 'no yes covers')

      // The write names another value than the person was shown, or changes a second setting with it.
      for (const input of [{ color: 'green' }, { color: 'blue', brightness: 9 }]) {
        const { id, yes } = yield* asked({ input, setting: { ...blue.setting!, write: { operationId: lampWrite.id, input } } })
        assert.include(yield* refusedSave({ changes, kernel, id, grant: yes() }), 'cannot change lamp.')
      }
      assert.strictEqual(yield* color, 'red')
    }),
  )

  lamp('is not made when the setting changed after the person was asked', ({ changes, kernel, color, asked }) =>
    Effect.gen(function* () {
      const { id, yes } = yield* asked()
      yield* personCalls(kernel.invoke(lampWrite, { color: 'green' }))
      assert.include(yield* refusedSave({ changes, kernel, id, grant: yes() }), 'changed after the person was asked')
      assert.strictEqual(yield* color, 'green')
    }),
  )

  lamp('waits a day for its yes, not longer', ({ changes, kernel, color, asked }) =>
    Effect.gen(function* () {
      const { id, yes } = yield* asked()
      yield* TestClock.adjust('24 hours')
      assert.include(yield* refusedSave({ changes, kernel, id, grant: yes() }), 'more than a day ago')
      assert.strictEqual(yield* color, 'red')
      assert.notStrictEqual((yield* asked()).id, id, 'asked again it is another request, which needs a yes of its own')
    }),
  )

  lamp('leaves nothing open for the agent: the same write without the yes is refused before and after', ({ changes, kernel, color, asked }) =>
    Effect.gen(function* () {
      const write = Effect.flip(agentCalls(kernel.invoke(lampWrite, { color: 'green' })))
      assert.include((yield* write).message, 'cannot change lamp.color')
      const { id, yes } = yield* asked()
      yield* saves({ changes, kernel, id, grant: yes() })
      assert.include((yield* withApproval(yes())(write)).message, 'cannot change lamp.color')
      assert.strictEqual(yield* color, 'blue')
    }),
  )

  lamp('that is not a setting runs once too, and not at all without the yes', ({ changes, kernel, asked }) =>
    Effect.gen(function* () {
      const count = yield* Ref.make(0)
      const { setting: _setting, ...call } = blue
      const { id, yes } = yield* asked({ ...call, setting: undefined })
      const once = agentCalls(
        Effect.provideService(
          changes.once(
            id,
            Ref.update(count, value => value + 1),
          ),
          Kernel,
          kernel,
        ),
      )
      assert.include((yield* Effect.flip(once)).message, 'no yes covers')
      yield* withApproval(yes())(once)
      assert.include((yield* Effect.flip(withApproval(yes())(once))).message, 'already made once')
      assert.strictEqual(yield* Ref.get(count), 1)
    }),
  )
})

describe('a change that fails after its yes was used', () => {
  const again = 'The yes is used up, so the agent has to ask again.'

  lamp('says that nothing was changed when nothing was, and needs a new yes', ({ changes, kernel, color, asked }) =>
    Effect.gen(function* () {
      const { id, yes } = yield* asked({ setting: { ...blue.setting!, write: { operationId: lampWrite.id, input: { color: 'green' } } } })
      const message = yield* refusedSave({ changes, kernel, id, grant: yes() })
      assert.include(message, 'lamp.color could not be saved: ')
      assert.include(message, `. Nothing was changed. ${again}`)
      assert.strictEqual(yield* color, 'red')
      assert.include(yield* refusedSave({ changes, kernel, id, grant: yes() }), 'no such change was asked for', 'the same yes never tries twice')
      assert.notStrictEqual((yield* asked()).id, id)
    }),
  )

  lamp('says that a part of it may have been changed when what it changes reads otherwise', ({ changes, kernel, color, asked }) =>
    Effect.gen(function* () {
      const { id, yes } = yield* asked({ setting: { ...blue.setting!, write: { operationId: lampHalf.id, input: { color: 'blue' } } } })
      assert.include(
        yield* refusedSave({ changes, kernel, id, grant: yes() }),
        `could not be saved: the disk is full. Nothing or only a part of it was changed. ${again}`,
      )
      assert.strictEqual(yield* color, 'blue')
      assert.lengthOf(yield* changes.list, 0)
    }),
  )

  lamp('says the same for a change that is not a setting', ({ changes, kernel, asked }) =>
    Effect.gen(function* () {
      const fails = (half: boolean) =>
        Effect.gen(function* () {
          const { id, yes } = yield* asked({ setting: undefined })
          const change = half ? Effect.asVoid(kernel.invoke(lampHalf, { color: 'blue' })) : Effect.fail(diskFull)
          const error = yield* Effect.flip(withApproval(yes())(agentCalls(Effect.provideService(changes.once(id, change), Kernel, kernel))))

          return error.message
        })
      assert.strictEqual(yield* fails(false), `the disk is full. Nothing was changed. ${again}`)
      assert.strictEqual(yield* fails(true), `the disk is full. Nothing or only a part of it was changed. ${again}`)
    }),
  )
})

describe('taking back a change', () => {
  lamp('is for a person alone, puts back what was there, and the yes does not make it again', ({ changes, kernel, color, asked }) =>
    Effect.gen(function* () {
      const { id, yes } = yield* asked()
      yield* saves({ changes, kernel, id, grant: yes() })
      const takeBack = Effect.provideService(changes.takeBack(id), Kernel, kernel)
      assert.include((yield* Effect.flip(withApproval(yes())(agentCalls(takeBack)))).message, 'only a person')
      assert.strictEqual(yield* color, 'blue')

      assert.strictEqual((yield* personCalls(takeBack)).state, 'takenBack')
      assert.strictEqual(yield* color, 'red')
      assert.include(yield* refusedSave({ changes, kernel, id, grant: yes() }), 'taken back')
      assert.include((yield* Effect.flip(personCalls(takeBack))).message, 'already taken back')
    }),
  )

  lamp('leaves alone what someone changed since', ({ changes, kernel, color, asked }) =>
    Effect.gen(function* () {
      const { id, yes } = yield* asked()
      yield* saves({ changes, kernel, id, grant: yes() })
      yield* personCalls(kernel.invoke(lampWrite, { color: 'green' }))
      assert.include((yield* Effect.flip(personCalls(Effect.provideService(changes.takeBack(id), Kernel, kernel)))).message, 'changed this again since')
      assert.strictEqual(yield* color, 'green')
    }),
  )

  lamp('needs a sign-in that may make the change itself', ({ changes, kernel, color, asked }) =>
    Effect.gen(function* () {
      const { id, yes } = yield* asked()
      yield* saves({ changes, kernel, id, grant: yes() })
      const signedIn = (...may: ReadonlyArray<string>) =>
        personCalls(Effect.provideService(changes.takeBack(id), Kernel, kernel)).pipe(Effect.provideService(CallerGrant, new Set(may)))
      assert.include((yield* Effect.flip(signedIn('approvals.takeBack', lampRead.id))).message, 'cannot make this change itself')
      assert.strictEqual(yield* color, 'blue')
      yield* signedIn('approvals.takeBack', lampRead.id, lampWrite.id)
      assert.strictEqual(yield* color, 'red')
    }),
  )
})
