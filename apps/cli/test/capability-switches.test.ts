import { Effect, Schema } from 'effect'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { builtin, distributionBuiltins } from '@notrecode/runtime'
import { assert, describe, it } from '@effect/vitest'
import { capabilities, entriesOf } from '../src/capabilities.ts'
import { cliBuiltins } from '../src/profile.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

/** Entries a command never turns on by capability: agent-runtimes spends a subscription. Code mode is a built-in entry on by default. */
const optIn = new Set(['agent-runtimes'])

const switched = new Set(capabilities.flatMap(entriesOf))

describe("the CLI's capability switches", () => {
  it('declares an entry for every capability, each with a description and a config Schema', () => {
    const entries = cliBuiltins({ enabled: new Set(), scripted: undefined, autoWorkspace: false })(builtinPlugins)
    const ids = new Set(entries.map(entry => entry.id))
    for (const id of switched) assert.isTrue(ids.has(id), `${id} is declared`)
    for (const entry of entries.filter(each => switched.has(each.id))) {
      assert.isNotEmpty(entry.description, `${entry.id} says what it is for`)
      assert.isDefined(entry.configSchema, `${entry.id} has a config Schema, which the settings registry reads`)
    }
  })

  it('a boot that loads plugin files turns on what each entry declares with startsOnServer, with no list naming it (w3h8vn5r)', () => {
    // A built-in from outside this repository: its own entry says it starts on a server, and no CLI list names it.
    const outside = builtin({
      id: 'outside',
      description: 'outside',
      enabledByDefault: false,
      startsOnServer: 'always',
      config: Schema.Struct({}),
      load: async () => [],
    })
    const on = (serverStarts: boolean) =>
      new Set(
        cliBuiltins({ enabled: new Set(['sessions']), scripted: undefined, autoWorkspace: false, serverStarts })([...builtinPlugins, outside]).flatMap(entry =>
          entry.enabledByDefault ? [entry.id] : [],
        ),
      )
    for (const id of ['outside', 'models', 'agent-loop', 'tools', 'processes-supervisor', 'config', 'sessions']) assert.isTrue(on(true).has(id), id)
    assert.isFalse(on(true).has('ai-accounts'), 'a capability no server starts stays the command’s own choice')
    assert.isFalse(on(false).has('outside'), 'a command that loads no plugin files keeps only its own capabilities')
    assert.isFalse(on(false).has('models'))
  })

  it('turns on exactly the capabilities a command names, and keeps every other entry declared and off', () => {
    const all = cliBuiltins({ enabled: new Set(capabilities), scripted: undefined, autoWorkspace: false })(builtinPlugins)
    for (const entry of all.filter(each => switched.has(each.id))) assert.isTrue(entry.enabledByDefault, `${entry.id} is on when its capability is`)
    assert.isTrue(
      all.filter(entry => optIn.has(entry.id)).every(entry => !entry.enabledByDefault),
      'agent-runtimes stays off until a plugin entry or setup turns it on',
    )
    assert.isTrue(
      all.some(entry => entry.id === 'codemode' && entry.enabledByDefault),
      'code mode is a built-in entry on by default',
    )
    const none = cliBuiltins({ enabled: new Set(), scripted: undefined, autoWorkspace: false })(builtinPlugins)
    assert.deepStrictEqual(
      none.filter(entry => entry.enabledByDefault && (switched.has(entry.id) || optIn.has(entry.id))).map(entry => entry.id),
      [],
      'an empty enabled set turns no capability on',
    )
  })
})
