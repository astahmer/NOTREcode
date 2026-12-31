import '../../support/no-network.ts'
import { contribute } from '@notrecode/kernel/contribution'
import { ResolutionError } from '@notrecode/kernel/errors'
import type { WireError } from '@notrecode/kernel/errors'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { describe, expect, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Ref, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { ChildProcessSpawner } from 'effect/process'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { prCockpitPlugin } from '../../../src/plugin.ts'
import { codeHostMessage, CodeHostGuidance } from '../../../src/server/forge/code-host-guidance.ts'
import { makeLazyForgeRegistry } from '../../../src/server/forge/forge-registry.ts'
import { readWritingCompletion } from '../../../src/server/pull-requests/writing-completion.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import { layerInMemorySqlClient } from '../../support/node-sqlite-sql-client.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeScriptedChildProcessSpawner } from '../../support/scripted-child-process-spawner.ts'

type FakeStatus = 'enabled' | 'settings-only' | 'not-installed' | 'disabled' | 'failed' | 'pending'

interface FakePlugin {
  readonly id: string
  readonly name: string
  readonly status: FakeStatus
}

interface FakeKernelOptions {
  readonly list: ReadonlyArray<FakePlugin> | 'fail'
  readonly requires?: Readonly<Record<string, ReadonlyArray<string> | 'fail'>>
}

const inputId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))
const inputJson = Schema.decodeUnknownSync(Schema.Json)

const failure = (operationId: string): WireError =>
  new ResolutionError({ operationId, kind: 'UnknownOperation', involved: [], message: `Fake kernel serves no ${operationId}` })

const makeFakeKernel = (options: FakeKernelOptions) => {
  const calls: Array<{ readonly operation: string; readonly input: unknown }> = []
  const kernel: Pick<KernelShape, 'invokeEncoded'> = {
    invokeEncoded: (operationId, input) =>
      Effect.suspend((): Effect.Effect<Schema.Json, WireError> => {
        calls.push({ operation: operationId, input })
        if (operationId === 'plugins.list') {
          return options.list === 'fail'
            ? Effect.fail(failure(operationId))
            : Effect.succeed(inputJson(options.list.map(plugin => ({ id: plugin.id, name: plugin.name, status: plugin.status }))))
        }
        if (operationId === 'plugins.info') {
          const { id } = inputId(input)
          const requires = options.requires?.[id]
          return requires === undefined || requires === 'fail' ? Effect.fail(failure(operationId)) : Effect.succeed({ requires: [...requires] })
        }
        return Effect.fail(failure(operationId))
      }),
  }

  return { kernel, calls }
}

const generic = 'PR Cockpit has no code host to read. Enable a code host plugin for PR Cockpit in Settings › Plugins, then select Refresh.'

const pluginStatuses = ['enabled', 'settings-only', 'not-installed', 'disabled', 'failed', 'pending'] as const

const pluginsListFixture = defineOperation({
  id: 'plugins.list',
  kind: 'query',
  description: 'fixture: lists the plugins code host guidance reads',
  input: Schema.Struct({ query: Schema.optionalKey(Schema.String), onboarding: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, status: Schema.Literals(pluginStatuses) })),
})

const pluginsInfoFixture = defineOperation({
  id: 'plugins.info',
  kind: 'query',
  description: 'fixture: names the requirements of one plugin for code host guidance',
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ requires: Schema.Array(Schema.String) }),
})

const guidanceFixturePlugin = Effect.gen(function* () {
  const listCalls = yield* Ref.make(0)
  const infoCalls = yield* Ref.make(0)
  const plugin = definePlugin({
    id: 'fixture-plugin-manager',
    version: '1.0.0',
    operations: [pluginsListFixture, pluginsInfoFixture],
    setup: Effect.succeed([
      contribute(pluginsListFixture).impl({
        name: 'fixture-plugin-manager',
        run: () =>
          Ref.update(listCalls, count => count + 1).pipe(
            Effect.as([
              { id: 'example-forge', name: 'Example forge', status: 'disabled' as const },
              { id: 'other', name: 'Other plugin', status: 'disabled' as const },
            ]),
          ),
      }),
      contribute(pluginsInfoFixture).impl({
        name: 'fixture-plugin-manager',
        run: input => Ref.update(infoCalls, count => count + 1).pipe(Effect.as({ requires: input.id === 'example-forge' ? ['pr-cockpit'] : ['threads'] })),
      }),
    ]),
  })

  return { plugin, listCalls, infoCalls }
})

describe('CodeHostGuidance', () => {
  it.effect('names the one switched-off plugin that requires PR Cockpit, with its enable command', () =>
    Effect.gen(function* () {
      const { kernel, calls } = makeFakeKernel({
        list: [
          { id: 'pr-cockpit', name: 'PR Cockpit', status: 'enabled' },
          { id: 'example-forge', name: 'Example forge', status: 'disabled' },
          { id: 'other', name: 'Other plugin', status: 'disabled' },
        ],
        requires: { 'pr-cockpit': ['pr-cockpit'], 'example-forge': ['pr-cockpit'], other: ['threads'] },
      })

      expect(yield* CodeHostGuidance.read(kernel)).toBe(
        'PR Cockpit has no code host to read. Enable Example forge with `notre plugins enable example-forge` or in Settings › Plugins, then select Refresh.',
      )
      expect(calls.map(call => call.operation).toSorted()).toEqual(['plugins.info', 'plugins.info', 'plugins.list'])
      expect(calls.find(call => call.operation === 'plugins.list')?.input).toEqual({ onboarding: false })
      expect(
        calls
          .filter(call => call.operation === 'plugins.info')
          .map(call => inputId(call.input).id)
          .toSorted(),
      ).toEqual(['example-forge', 'other'])
    }),
  )

  it.effect('names each switched-off plugin that requires PR Cockpit with its own command', () =>
    Effect.gen(function* () {
      const { kernel } = makeFakeKernel({
        list: [
          { id: 'alpha', name: 'Alpha forge', status: 'disabled' },
          { id: 'beta', name: 'Beta forge', status: 'disabled' },
        ],
        requires: { alpha: ['pr-cockpit'], beta: ['pr-cockpit@^1.0.0'] },
      })

      expect(yield* CodeHostGuidance.read(kernel)).toBe(
        'PR Cockpit has no code host to read. Enable Alpha forge with `notre plugins enable alpha` or Beta forge with `notre plugins enable beta` or in Settings › Plugins, then select Refresh.',
      )
    }),
  )

  it.effect('gives the generic sentence when no switched-off plugin requires PR Cockpit', () =>
    Effect.gen(function* () {
      const { kernel } = makeFakeKernel({
        list: [
          { id: 'example-forge', name: 'Example forge', status: 'enabled' },
          { id: 'other', name: 'Other plugin', status: 'disabled' },
        ],
        requires: { other: ['threads'] },
      })

      expect(yield* CodeHostGuidance.read(kernel)).toBe(generic)
    }),
  )

  it.effect('gives the generic sentence when plugins.list is refused and never fails', () =>
    Effect.gen(function* () {
      const { kernel } = makeFakeKernel({ list: 'fail' })

      expect(yield* CodeHostGuidance.read(kernel)).toBe(generic)
    }),
  )

  it.effect('gives the generic sentence when plugins.info is refused and never fails', () =>
    Effect.gen(function* () {
      const { kernel } = makeFakeKernel({
        list: [{ id: 'example-forge', name: 'Example forge', status: 'disabled' }],
        requires: { 'example-forge': 'fail' },
      })

      expect(yield* CodeHostGuidance.read(kernel)).toBe(generic)
    }),
  )

  it('says when the code hosts could not be read, with the reason and no doubled full stop', () => {
    const away = new ResolutionError({
      operationId: 'prCockpit.forge.hosts',
      kind: 'UnknownOperation',
      involved: [],
      message: 'The host registry is away.',
    })

    expect(CodeHostGuidance.unreadable(away)).toBe(
      'PR Cockpit could not read its code hosts: ResolutionError: The host registry is away. Check the plugins in Settings › Plugins, then select Refresh.',
    )
    expect(CodeHostGuidance.unreadable(failure('prCockpit.forge.hosts'))).toBe(
      'PR Cockpit could not read its code hosts: ResolutionError: Fake kernel serves no prCockpit.forge.hosts. Check the plugins in Settings › Plugins, then select Refresh.',
    )
  })

  it.effect('answers the unreadable text once and today’s guidance on the next read as soon as the hosts read works', () =>
    Effect.gen(function* () {
      const hosts = yield* Ref.make<Effect.Effect<unknown, WireError>>(Effect.fail(failure('prCockpit.forge.hosts')))
      const read = () => Effect.flatMap(Ref.get(hosts), current => codeHostMessage(current, Effect.succeed(CodeHostGuidance.genericMessage)))

      expect(yield* read()).toBe(
        'PR Cockpit could not read its code hosts: ResolutionError: Fake kernel serves no prCockpit.forge.hosts. Check the plugins in Settings › Plugins, then select Refresh.',
      )
      yield* Ref.set(hosts, Effect.succeed([]))
      expect(yield* read()).toBe(CodeHostGuidance.genericMessage)
    }),
  )

  it.effect('wires the sentence through the registry only when no host is registered, and never looks up when another host is asked', () =>
    Effect.gen(function* () {
      const target = makePullRequestTarget(7)
      const input = { pullRequest: target, kind: 'mention' as const, search: '' }
      const { kernel, calls } = makeFakeKernel({
        list: [{ id: 'example-forge', name: 'Example forge', status: 'disabled' }],
        requires: { 'example-forge': ['pr-cockpit'] },
      })
      const empty = makeLazyForgeRegistry(Effect.succeed([]), CodeHostGuidance.read(kernel))

      const refused = yield* readWritingCompletion(empty, input)
      expect(refused).toEqual({
        _tag: 'UnsupportedHost',
        host: target.host,
        message:
          'PR Cockpit has no code host to read. Enable Example forge with `notre plugins enable example-forge` or in Settings › Plugins, then select Refresh.',
      })
      expect(calls.map(call => call.operation).toSorted()).toEqual(['plugins.info', 'plugins.list'])

      let lookups = 0
      const forge = makeInMemoryForgeStrategy({ host: 'github.com', viewer: 'ada' })
      const other = makeLazyForgeRegistry(
        Effect.succeed([forge.strategy]),
        Effect.sync(() => {
          lookups += 1
          return 'Should not be read'
        }),
      )
      const elsewhere = yield* readWritingCompletion(other, {
        ...input,
        pullRequest: { ...target, host: ForgeHost.make('forge.example') },
      })
      expect(elsewhere).toEqual({
        _tag: 'UnsupportedHost',
        host: 'forge.example',
        message: 'No forge PR Cockpit knows serves forge.example',
      })
      expect(lookups).toBe(0)
    }),
  )

  it.effect('shares one plugins.list read across refused reads close together, then asks again after thirty seconds', () =>
    Effect.gen(function* () {
      const fixture = yield* guidanceFixturePlugin
      const scripted = makeScriptedChildProcessSpawner(() => ({ _tag: 'NotInstalled' }))
      const services = Layer.mergeAll(
        FileSystem.layerNoop({}),
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, scripted.spawner),
        layerInMemorySqlClient,
      )
      const kernel = yield* makeKernel([prCockpitPlugin, fixture.plugin]).pipe(Effect.provide(services))
      const read = () =>
        kernel.invokeEncoded('prCockpit.pullRequests.writingCompletion', {
          pullRequest: { host: 'github.com', repository: 'octo-org/octo-repo', number: 7 },
          kind: 'mention',
          search: '',
        })
      const expected = {
        _tag: 'UnsupportedHost',
        host: 'github.com',
        message:
          'PR Cockpit has no code host to read. Enable Example forge with `notre plugins enable example-forge` or in Settings › Plugins, then select Refresh.',
      }

      expect(yield* read()).toEqual(expected)
      expect(yield* read()).toEqual(expected)
      expect(yield* read()).toEqual(expected)
      expect(yield* Ref.get(fixture.listCalls)).toBe(1)
      expect(yield* Ref.get(fixture.infoCalls)).toBe(2)

      yield* TestClock.adjust('31 seconds')
      expect(yield* read()).toEqual(expected)
      expect(yield* Ref.get(fixture.listCalls)).toBe(2)
    }).pipe(Effect.scoped),
  )
})
