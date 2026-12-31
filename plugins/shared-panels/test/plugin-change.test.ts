import { assert, describe, it } from '@effect/vitest'
import { EventBus, EventBuses } from '@notrecode/events-bus'
import { OperationDenied } from '@notrecode/kernel/errors'
import { notExposed } from '@notrecode/kernel/not-exposed'
import { asPluginService } from '@notrecode/kernel/plugin-service'
import { CallerGrant, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/storage-test/database'
import { SharedPanelRefused } from '@notrecode/runtime-contracts/shared-panel-feed'
import { sharedPanelsChangeAs, sharePanel } from '@notrecode/runtime-contracts/shared-panels'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { sharedPanelsGet } from '../src/contracts.ts'
import { sharedPanelsPlugin } from '../src/index.ts'

/**
 * An installed plugin's server code sets values of the panels of its own kinds: the call runs as the plugin
 * (`asPluginService` gives it a service participant named by the host, the caller as `onBehalfOf`), with the rights of
 * the call it answers, and the store names the plugin as the writer. Nothing here is taken from the input.
 */

const database = temporaryDatabase('shared-panels-plugin-change.db')
const alice = human('alice')
const coder = agent('coder')

// A plugin that owns a kind only people write, and one that owns a kind agents and programs write too.
const boards = definePlugin({
  id: 'boards',
  version: '1',
  operations: [],
  setup: Effect.succeed(sharePanel({ kind: 'board', plugin: 'boards' })),
})
const pages = definePlugin({
  id: 'pages',
  version: '1',
  operations: [],
  setup: Effect.succeed(sharePanel({ kind: 'page', plugin: 'pages', writers: 'anyone' })),
})

type Services = SqlClient.SqlClient | EventBus

const start = (plugins: ReadonlyArray<Plugin<Services>> = [boards, pages]) =>
  Effect.gen(function* () {
    const bus = yield* EventBuses.inProcess()
    return yield* makeKernel([sharedPanelsPlugin({ agentHears: 'off' }), ...plugins]).pipe(Effect.provideService(EventBus, bus))
  })

/** The call an installed plugin's server code gets, for the call it answers: what `asPluginService` builds. */
const asPlugin = (plugin: string, answering: Invocation): Invocation => ({
  participant: { id: plugin, kind: 'service', onBehalfOf: answering.participant },
  scope: answering.scope,
  correlationId: answering.correlationId,
})

const change = (kernel: KernelShape, as: Invocation, kind: string, changes: (typeof sharedPanelsChangeAs.input.Type)['changes']) =>
  kernel.invoke(sharedPanelsChangeAs, { thread: 't1', kind, id: 'one', changes }).pipe(withInvocation(as))

const refusalOf = <A, R>(call: Effect.Effect<A, unknown, R>) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(call)
    assert.instanceOf(error, SharedPanelRefused)
    if (!(error instanceof SharedPanelRefused)) return error
    assert.isAbove(error.hint.length, 0)

    return error
  })

describe('a plugin sets the values of its own panel kinds', () => {
  it.effect('a plugin writing for a person keeps the device limits on setting values', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const write = (operations: string[]) =>
        kernel
          .invoke(sharedPanelsChangeAs, {
            thread: 't1',
            kind: 'board',
            id: 'one',
            changes: [{ key: 'title', value: 'Plan', revision: 0 }],
          })
          .pipe(asPluginService('boards'), withInvocation(alice), Effect.provideService(CallerGrant, new Set(['boards.rename', ...operations])))

      const denied = yield* Effect.flip(write(['sharedPanels.get']))
      assert.instanceOf(denied, OperationDenied)
      assert.deepStrictEqual(denied, notExposed('sharedPanels.set'))
      const read = yield* kernel.invoke(sharedPanelsGet, { thread: 't1' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(read.panels, [])
      assert.isTrue((yield* write(['sharedPanels.set'])).saved)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a kind it declares is written for the person who asked, and the store names the plugin as the writer', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const saved = yield* change(kernel, asPlugin('boards', alice), 'board', [{ key: 'title', value: 'Plan', revision: 0 }])
      assert.isTrue(saved.saved)

      const read = yield* kernel.invoke(sharedPanelsGet, { thread: 't1' }).pipe(withInvocation(alice))
      assert.strictEqual(read.panels[0]?.values.title, 'Plan')

      // The stored client is the pair of writer and client; the writer is the plugin, followed by the caller it answers.
      const sql = yield* SqlClient.SqlClient
      const rows = yield* sql`SELECT json_extract(client, '$[0]') AS writer FROM shared_panel_value WHERE key = 'title'`
      assert.deepStrictEqual(rows, [{ writer: JSON.stringify(['boards', null, ['alice', null]]) }])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a kind another plugin declares is refused, and nothing is saved', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const error = yield* refusalOf(change(kernel, asPlugin('pages', alice), 'board', [{ key: 'title', value: 'Stolen', revision: 0 }]))
      assert.strictEqual(error.reason, 'not-declared')

      const read = yield* kernel.invoke(sharedPanelsGet, { thread: 't1' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(read.panels, [])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a call that is not a plugin’s own cannot sign for one, even for a kind someone declares', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const error = yield* refusalOf(change(kernel, alice, 'board', [{ key: 'title', value: 'Plan', revision: 0 }]))
      assert.strictEqual(error.reason, 'not-declared')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a person-only kind is refused for a call an agent makes, and an anyone kind is written for it', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const refused = yield* refusalOf(change(kernel, asPlugin('boards', coder), 'board', [{ key: 'title', value: 'Plan', revision: 0 }]))
      assert.strictEqual(refused.reason, 'people-only')

      const saved = yield* change(kernel, asPlugin('pages', coder), 'page', [{ key: 'title', value: 'Plan', revision: 0 }])
      assert.isTrue(saved.saved)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a plugin never writes a person’s own values, even for a kind the person may change', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const refused = yield* refusalOf(change(kernel, asPlugin('pages', alice), 'page', [{ key: 'me/mood', value: 'fine', revision: 0 }]))
      assert.strictEqual(refused.reason, 'people-only')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
