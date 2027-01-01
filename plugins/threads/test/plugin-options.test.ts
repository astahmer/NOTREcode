import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposureOf } from '@notrecode/runtime-contracts/exposure-groups'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Effect, Schema } from 'effect'
import { threadsBuiltin } from '../src/builtin.ts'
import { threadsFactsChanges, threadsFactsNotify } from '../src/facts-contracts.ts'
import { makeThreadsPlugin } from '../src/index.ts'
import { ThreadsConfig, threadsOptionsOf } from '../src/settings.ts'
import { DEFAULT_SNOOZE_PRESETS } from '../src/snooze.ts'
import { database } from './harness.ts'

/**
 * The threads plugin's options: `phoneLanding` adds the phone's landing (the threads to resume above a new-thread
 * composer) to the plugin's contributions. By default a phone's new page is its composer alone.
 */

const layoutBase = definePlugin({
  id: 'layout',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const entriesOf = (loaded: ReadonlyArray<ReturnType<typeof makeThreadsPlugin>>) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([layoutBase, ...loaded])
    return yield* kernel.invoke(uiContributions, {})
  }).pipe(Effect.provide(database))

describe('threads’ phoneLanding option', () => {
  it.effect('leaves the landing out by default and with phoneLanding: false, and keeps the thread list panel', () =>
    Effect.gen(function* () {
      for (const loaded of [makeThreadsPlugin({ phoneLanding: false }), makeThreadsPlugin({}), makeThreadsPlugin()]) {
        const entries = yield* entriesOf([loaded])
        assert.isUndefined(
          entries.find(entry => entry.id === 'threads:landing'),
          'no list above the composer',
        )
        assert.isDefined(entries.find(entry => entry.id === 'threads'))
      }
    }),
  )

  it.effect('the builtin’s options turn the landing on for an installation that sets phoneLanding true', () =>
    Effect.gen(function* () {
      const options = threadsOptionsOf({ phoneLanding: true })
      const entries = yield* entriesOf([makeThreadsPlugin(options)])
      assert.isDefined(entries.find(entry => entry.id === 'threads:landing'))
    }),
  )

  it('describes phoneLanding as an optional boolean that defaults to false', () => {
    assert.strictEqual(threadsBuiltin.config, ThreadsConfig)
    assert.deepStrictEqual(Schema.decodeUnknownSync(ThreadsConfig)({}), {})
    assert.deepStrictEqual(Schema.decodeUnknownSync(ThreadsConfig)({ phoneLanding: false }), { phoneLanding: false })
    assert.deepStrictEqual(Schema.decodeUnknownSync(ThreadsConfig)({ phoneLanding: true }), { phoneLanding: true })
    assert.strictEqual(threadsOptionsOf({}).phoneLanding, false)
    assert.strictEqual(threadsOptionsOf({ phoneLanding: true }).phoneLanding, true)
    const document = JSON.stringify(Schema.toJsonSchemaDocument(ThreadsConfig))
    assert.include(document, 'threads to resume above the new-thread composer')
    assert.include(document, 'Default false')
  })
})

describe('threads’ phoneHeader option', () => {
  it('describes phoneHeader as title by default and project as the other choice', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(ThreadsConfig)({}), {})
    assert.deepStrictEqual(Schema.decodeUnknownSync(ThreadsConfig)({ phoneHeader: 'title' }), { phoneHeader: 'title' })
    assert.deepStrictEqual(Schema.decodeUnknownSync(ThreadsConfig)({ phoneHeader: 'project' }), { phoneHeader: 'project' })
    assert.throws(() => Schema.decodeUnknownSync(ThreadsConfig)({ phoneHeader: 'wide' }))
    const document = JSON.stringify(Schema.toJsonSchemaDocument(ThreadsConfig))
    assert.include(document, 'Default title')
  })
})

describe('threads’ listDisplay option', () => {
  it('describes listDisplay as an optional struct of optional switches, every field left out keeping today’s list', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(ThreadsConfig)({}), {})
    assert.deepStrictEqual(Schema.decodeUnknownSync(ThreadsConfig)({ listDisplay: {} }), { listDisplay: {} })
    assert.deepStrictEqual(Schema.decodeUnknownSync(ThreadsConfig)({ listDisplay: { dense: false, creators: false, projectIcon: true } }), {
      listDisplay: { dense: false, creators: false, projectIcon: true },
    })
    assert.deepStrictEqual(Schema.decodeUnknownSync(ThreadsConfig)({ listDisplay: { projectName: true } }), {
      listDisplay: { projectName: true },
    })
    assert.deepStrictEqual(
      Schema.decodeUnknownSync(ThreadsConfig)({
        listDisplay: { filterRow: false, modelLogos: false, largeIcon: true, quietHead: true },
      }),
      { listDisplay: { filterRow: false, modelLogos: false, largeIcon: true, quietHead: true } },
    )
    const document = JSON.stringify(Schema.toJsonSchemaDocument(ThreadsConfig))
    assert.include(document, 'The defaults of the thread list’s Display menu')
    assert.include(document, 'Does nothing while Compact rows is on')
    assert.include(document, 'On a phone, draw a quiet head')
  })
})

describe('threads’ snoozePresets option', () => {
  it('describes snoozePresets as the Snooze menu’s ordered presets, defaulting to an hour and tomorrow 09:00', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(ThreadsConfig)({}), {})
    assert.deepStrictEqual(Schema.decodeUnknownSync(ThreadsConfig)({ snoozePresets: DEFAULT_SNOOZE_PRESETS }), {
      snoozePresets: DEFAULT_SNOOZE_PRESETS,
    })
    assert.deepStrictEqual(
      Schema.decodeUnknownSync(ThreadsConfig)({
        snoozePresets: [
          { kind: 'after', minutes: 180 },
          { kind: 'at', day: 'today', time: '18:00' },
          { kind: 'at', day: 'monday', time: '09:00' },
        ],
      }),
      {
        snoozePresets: [
          { kind: 'after', minutes: 180 },
          { kind: 'at', day: 'today', time: '18:00' },
          { kind: 'at', day: 'monday', time: '09:00' },
        ],
      },
    )
    assert.throws(() => Schema.decodeUnknownSync(ThreadsConfig)({ snoozePresets: [{ kind: 'after', minutes: 0 }] }))
    const document = JSON.stringify(Schema.toJsonSchemaDocument(ThreadsConfig))
    assert.include(document, 'The Snooze submenu’s presets, in order')
    assert.include(document, '"default":[{"kind":"after","minutes":60}')
  })
})

describe('the facts change feed', () => {
  it('serves the change signal to a page only, and refuses the internal notify on every exposed group', () => {
    const operations = [threadsFactsChanges, threadsFactsNotify]
    assert.deepStrictEqual(threadsFactsChanges.exposure, ['ui'])
    for (const expose of [['@default'], ['@ui'], ['@admin'], ['@guest'], ['@tools']]) {
      assert.notInclude([...exposureOf({ expose, operations })], threadsFactsNotify.id, `${expose.join()} exposes the internal notify`)
    }
    assert.include([...exposureOf({ expose: ['@ui'], operations })], threadsFactsChanges.id)
    for (const expose of [['@default'], ['@guest']]) {
      assert.notInclude([...exposureOf({ expose, operations })], threadsFactsChanges.id, `${expose.join()} follows a page signal`)
    }
  })
})
