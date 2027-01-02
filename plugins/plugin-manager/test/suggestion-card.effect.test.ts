// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { makeNodeHttpServer } from '@notrecode/transport'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect, FileSystem, Option, Path } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { pluginsInstallSuggested, pluginsCatalog, pluginsList } from '../src/contracts.ts'
import SuggestionCardIsland, { InstallSuggested, LoadCard, SuggestionCardMessage, SuggestionCardNoDeps, suggestionOfParams } from '../src/ui/suggestion-card.ts'
import { suggestionCard } from '../src/ui-metadata.ts'
import { scratch, session, writeFixture } from './harness.ts'

/**
 * The plugin suggestion card (`timeline.part:plugin-manager.suggestion`): the plugin's title and pitch from the catalog,
 * the agent's reason, Install (Enable for an installed plugin that is off) and Not now. The button calls
 * plugins.installSuggested, which only a person runs, installing and then enabling the plugin; Installed links to its settings; Not now hides the card in the page state; errors offer Retry.
 */

const boots = 30_000

const person: Invocation = { participant: { id: 'local', kind: 'human' }, scope: {}, correlationId: 'add-suggestion-person' }
const agent: Invocation = { participant: { id: 'agent:planner', kind: 'agent' }, scope: {}, correlationId: 'add-suggestion-agent' }

interface LoadedFields {
  readonly threadId: string
  readonly messageId: string
  readonly plugin: string
  readonly name: string
  readonly pitch: string
  readonly reason: string
  readonly added: boolean
  readonly installed: boolean
}

const loaded = (over: Partial<LoadedFields> = {}) =>
  SuggestionCardMessage.Loaded({
    threadId: 't1',
    messageId: 'm1',
    plugin: 'presence',
    name: 'Presence',
    pitch: 'See who is here while you edit.',
    reason: 'It shows who is in the thread.',
    added: false,
    installed: false,
    ...over,
  })

const card = (over: Partial<LoadedFields> = {}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(SuggestionCardNoDeps, {})
    s.resolve(LoadCard, loaded(over))

    return s
  })

describe('the plugin suggestion card', () => {
  it.effect('is a timeline.part:plugin-manager.suggestion SlotItem and the island module', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(suggestionCard, {
        _tag: 'SlotItem',
        plugin: 'plugin-manager',
        slot: 'timeline.part:plugin-manager.suggestion',
        id: 'plugin-manager.suggestion',
        title: 'Plugin suggestion',
        source: { _tag: 'Island', module: '@notrecode/plugin-manager/ui/suggestion-card' },
      })
      assert.isDefined(SuggestionCardIsland.component)
      assert.strictEqual(SuggestionCardIsland.events, IslandEvents)
    }),
  )

  it.effect('draws the plugin title, pitch, reason and Install, and Install dispatches the typed InstallSuggested command', () =>
    Effect.gen(function* () {
      const s = yield* card()
      s.expect(Locator.attr('data-part', 'suggestion-title')).toHaveText('Presence')
      s.expect(Locator.attr('data-part', 'suggestion-pitch')).toHaveText('See who is here while you edit.')
      s.expect(Locator.attr('data-part', 'suggestion-reason')).toHaveText('It shows who is in the thread.')
      s.expect(Locator.attr('data-part', 'suggestion-install')).toHaveText('Install')
      s.expect(Locator.attr('data-part', 'suggestion-not-now')).toHaveText('Not now')
      s.click(Locator.attr('data-part', 'suggestion-install'))
        .expectExact(InstallSuggested.make({ plugin: 'presence' }))
        .resolve(InstallSuggested, SuggestionCardMessage.Installed({ plugin: 'presence' }))
    }),
  )

  it.effect('After Install shows Installed with Open settings, and Not now hides the card for this message', () =>
    Effect.gen(function* () {
      const s = yield* card()
      s.click(Locator.attr('data-part', 'suggestion-install'))
        .expectExact(InstallSuggested.make({ plugin: 'presence' }))
        .resolve(InstallSuggested, SuggestionCardMessage.Installed({ plugin: 'presence' }))
        .expect(Locator.attr('data-part', 'suggestion-installed'))
        .toHaveText('Installed')
        .expect(Locator.attr('data-part', 'suggestion-install'))
        .toBeAbsent()
        .expect(Locator.attr('data-part', 'suggestion-open-settings'))
        .toHaveText('Open settings')
        .click(Locator.attr('data-part', 'suggestion-open-settings'))
        .emitted(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'config:presence' } }))

      const hidden = yield* card()
      hidden.click(Locator.attr('data-part', 'suggestion-not-now')).expect(Locator.attr('data-part', 'suggestion-card')).toBeAbsent()
    }),
  )

  it.effect('says Enable and Enabled for a plugin that is installed but off (Install is the word only for a new plugin)', () =>
    Effect.gen(function* () {
      const s = yield* card({ installed: true })
      s.expect(Locator.attr('data-part', 'suggestion-install'))
        .toHaveText('Enable')
        .click(Locator.attr('data-part', 'suggestion-install'))
        .expectExact(InstallSuggested.make({ plugin: 'presence' }))
        .resolve(InstallSuggested, SuggestionCardMessage.Installed({ plugin: 'presence' }))
        .expect(Locator.attr('data-part', 'suggestion-installed'))
        .toHaveText('Enabled')
    }),
  )

  it.effect('an Install error shows its message and Retry runs the same command again', () =>
    Effect.gen(function* () {
      const s = yield* card()
      s.click(Locator.attr('data-part', 'suggestion-install'))
        .expectExact(InstallSuggested.make({ plugin: 'presence' }))
        .resolve(InstallSuggested, SuggestionCardMessage.InstallFailed({ message: 'PluginPermissionsMissing: it asks for net.' }))
        .expect(Locator.attr('data-part', 'suggestion-error'))
        .toHaveText('PluginPermissionsMissing: it asks for net.')
        .expect(Locator.attr('data-part', 'suggestion-retry'))
        .toHaveText('Retry')
        .click(Locator.attr('data-part', 'suggestion-retry'))
        .expectExact(InstallSuggested.make({ plugin: 'presence' }))
        .resolve(InstallSuggested, SuggestionCardMessage.Installed({ plugin: 'presence' }))
    }),
  )

  it.effect('the part decodes its plugin and reason, refusing unreadable data', () =>
    Effect.sync(() => {
      const decoded = suggestionOfParams({ data: JSON.stringify({ plugin: 'presence', reason: 'See who is here.' }) })
      assert.isTrue(Option.isSome(decoded))
      assert.deepStrictEqual(Option.getOrThrow(decoded), { plugin: 'presence', reason: 'See who is here.' })
      assert.isTrue(Option.isNone(suggestionOfParams({ data: 'not json' })))
      assert.isTrue(Option.isNone(suggestionOfParams({ data: JSON.stringify({ plugin: '', reason: 'x' }) })))
    }),
  )

  it.live(
    'plugins.installSuggested installs then enables the plugin on a person’s press, and refuses an agent caller',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const source = path.join(dirs.sources, 'sugfixture')
        yield* writeFixture({ directory: source, id: 'sugfixture' })

        const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
        yield* server.serve(
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest

            return request.url === '/notrecode.catalog.json'
              ? HttpServerResponse.text(
                  JSON.stringify({
                    version: 2,
                    plugins: [{ id: 'sugfixture', name: 'Sug fixture', description: 'A plugin a card adds.', source, version: '1.0.0' }],
                  }),
                  { contentType: 'application/json', headers: { 'access-control-allow-origin': '*' } },
                )
              : HttpServerResponse.text('not found', { status: 404 })
          }),
        )
        const url = `${HttpServer.formatAddress(server.address)}/notrecode.catalog.json`
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({ plugins: { builtin: { 'plugin-manager': { config: { catalog: { sources: [{ url, name: 'test' }] } } } } } }),
        )

        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const catalog = yield* kernel.invoke(pluginsCatalog, { refresh: true }).pipe(withInvocation(person))
            assert.isDefined(catalog.entries.find(entry => entry.id === 'sugfixture'))

            const denied = yield* Effect.flip(kernel.invoke(pluginsInstallSuggested, { plugin: 'sugfixture' }).pipe(withInvocation(agent)))
            assert.strictEqual(denied._tag, 'OperationDenied')
            if (denied._tag === 'OperationDenied') assert.include(denied.reason, 'press Install or Enable on the plugin suggestion card')

            const added = yield* kernel.invoke(pluginsInstallSuggested, { plugin: 'sugfixture' }).pipe(withInvocation(person))
            assert.deepStrictEqual(added, { id: 'sugfixture', installed: true })
            const listed = yield* kernel.invoke(pluginsList, {}).pipe(withInvocation(person))
            assert.strictEqual(listed.find(plugin => plugin.id === 'sugfixture')?.status, 'enabled')

            const refused = yield* Effect.flip(kernel.invoke(pluginsInstallSuggested, { plugin: 'not-a-plugin' }).pipe(withInvocation(person)))
            assert.strictEqual(refused._tag, 'PluginSuggestionRefused')
            if (refused._tag === 'PluginSuggestionRefused') assert.strictEqual(refused.reason, 'not-in-catalog')
          }),
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    boots,
  )
})
