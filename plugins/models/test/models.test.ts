import { assert, describe, it } from '@effect/vitest'
import { usageRequests } from '@notrecode/observability/usage'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { Effect, Stream, Tracer } from 'effect'
import { modelsAccount, modelsInvoke, modelsList, modelsRecommend, type ModelRequest } from '../src/contracts.ts'
import { type ModelsSettings } from '../src/settings.ts'
import { offlineModels, scriptedModels } from '../src/scripted.ts'
import { anthropicProvider } from '../src/anthropic.ts'
import { deepseekProvider } from '../src/deepseek.ts'
import { ask, collect, modelsKernel, recordingTracer, textOf } from './harness.ts'

const price = { inputPerMillion: 3_000_000, outputPerMillion: 15_000_000, cachedInputPerMillion: 300_000 }

describe('models.invoke over the scripted provider', () => {
  it.effect('streams reasoning and text deltas, then a Finish with usage and cost', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([
        scriptedModels({
          price,
          turns: [
            { reasoning: ['think', 'ing'], text: ['Hel', 'lo'], usage: { inputTokens: 1_000, cachedTokens: 200, outputTokens: 100, reasoningTokens: 20 } },
          ],
        }),
      ])
      const parts = yield* collect(kernel, ask('scripted/default', 'hi'))
      assert.deepStrictEqual(
        parts.map(part => part._tag),
        ['ReasoningDelta', 'ReasoningDelta', 'TextDelta', 'TextDelta', 'Finish'],
      )
      assert.strictEqual(textOf(parts), 'Hello')
      const finish = parts.at(-1)
      assert(finish?._tag === 'Finish')
      assert.deepStrictEqual(finish.usage, { inputTokens: 1_000, cachedTokens: 200, cacheWriteTokens: 0, outputTokens: 100, reasoningTokens: 20 })
      // 800 uncached × $3 + 200 cached × $0.30 + 100 out × $15, per million tokens, in micro-dollars
      assert.strictEqual(finish.costMicros, 2_400 + 60 + 1_500)
      assert.isTrue(finish.measured)
      assert.strictEqual(finish.reason, 'stop')
      assert.strictEqual(finish.model, 'scripted/default')
    }),
  )

  it.effect('returns tool calls as parts with JSON params instead of running them', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([
        scriptedModels({ turns: [{ text: ['Reading.'], toolCalls: [{ id: 'c1', name: 'read', params: { path: 'README.md' } }] }] }),
      ])
      const parts = yield* collect(kernel, {
        ...ask('scripted/default', 'open the readme'),
        tools: [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
      })
      const call = parts.find(part => part._tag === 'ToolCall')
      assert.deepStrictEqual(call, { _tag: 'ToolCall', id: 'c1', name: 'read', params: { path: 'README.md' } })
      const finish = parts.at(-1)
      assert(finish?._tag === 'Finish')
      assert.strictEqual(finish.reason, 'tool-calls')
    }),
  )

  it.effect('a call to a tool the request did not offer fails with invalid-output', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([scriptedModels({ turns: [{ toolCalls: [{ name: 'rm', params: {} }] }] })])
      const error = yield* Effect.flip(collect(kernel, { ...ask('scripted/default', 'x'), tools: [{ name: 'read', parameters: { type: 'object' } }] }))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'invalid-output')
    }),
  )

  it.effect('a request that accepts unoffered tool calls gets the call back as a ToolCall part', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([scriptedModels({ turns: [{ toolCalls: [{ id: 'c1', name: 'rm', params: { path: 'a.txt' } }] }] })])
      const parts = yield* collect(kernel, {
        ...ask('scripted/default', 'x'),
        tools: [{ name: 'read', parameters: { type: 'object' } }],
        acceptUnofferedToolCalls: true,
      })
      assert.deepStrictEqual(
        parts.find(part => part._tag === 'ToolCall'),
        { _tag: 'ToolCall', id: 'c1', name: 'rm', params: { path: 'a.txt' } },
      )
    }),
  )

  it.effect('a turn can answer what it was asked: tool results reach the next call', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([
        scriptedModels({
          turns: [
            { toolCalls: [{ id: 'c1', name: 'read', params: { path: 'a.txt' } }] },
            request => {
              const last = request.messages.at(-1)
              const result = last?.role === 'tool' ? last.content[0]?.result : undefined
              return { text: [`file says ${String(result)}`] }
            },
          ],
        }),
      ])
      const tools = [{ name: 'read', parameters: { type: 'object' } }]
      const first = yield* collect(kernel, { ...ask('scripted/default', 'read a.txt'), tools })
      const call = first.find(part => part._tag === 'ToolCall')
      assert(call?._tag === 'ToolCall')
      const second = yield* collect(kernel, {
        model: 'scripted/default',
        tools,
        messages: [
          { role: 'user', content: 'read a.txt' },
          { role: 'assistant', content: [{ _tag: 'ToolCall', id: call.id, name: call.name, params: call.params }] },
          { role: 'tool', content: [{ _tag: 'ToolResult', id: call.id, name: call.name, result: 'hello', isError: false }] },
        ],
      })
      assert.strictEqual(textOf(second), 'file says hello')
    }),
  )

  it.effect('the encoded transport path decodes the request and encodes parts', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([scriptedModels({ turns: [{ text: ['ok'] }] })])
      const encoded = yield* Stream.runCollect(kernel.streamEncoded('models.invoke', ask('scripted/default', 'hi')))
      assert.deepStrictEqual(Array.from(encoded)[0], { _tag: 'TextDelta', delta: 'ok' })
      const rejected = yield* Effect.flip(Stream.runCollect(kernel.streamEncoded('models.invoke', { model: 'no-provider-prefix', messages: [] })))
      assert.strictEqual(rejected._tag, 'InvalidInput')
    }),
  )
})

describe('usage', () => {
  it.effect('records each call through usage.record with measured tokens and cost', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([scriptedModels({ price, turns: [{ text: ['a'], usage: { inputTokens: 1_000_000, outputTokens: 10_000 } }] })])
      yield* collect(kernel, ask('scripted/default', 'hi'))
      const report = yield* kernel.invoke(usageReport, { groupBy: 'model' })
      assert.deepStrictEqual(report.groups, [
        {
          key: 'scripted/default',
          calls: 1,
          modelCalls: 1,
          inputTokens: 1_000_000,
          outputTokens: 10_000,
          cachedTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costMicros: 3_000_000 + 150_000,
          estimatedCalls: 0,
        },
      ])
    }),
  )

  it.effect('records the reasoning tokens the provider reports, apart from the output it spent them on', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([
        scriptedModels({ price, turns: [{ text: ['a'], usage: { inputTokens: 1_000, outputTokens: 400, reasoningTokens: 250 } }] }),
      ])
      yield* collect(kernel, ask('scripted/default', 'hi'))
      const report = yield* kernel.invoke(usageReport, { groupBy: 'model' })
      assert.deepInclude(report.groups[0], { outputTokens: 400, reasoningTokens: 250 })
    }),
  )

  it.effect('a provider that reports no usage is recorded as estimated', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([scriptedModels({ turns: [{ text: ['12345678'] }] })])
      const parts = yield* collect(kernel, ask('scripted/default', 'abcd'))
      const finish = parts.at(-1)
      assert(finish?._tag === 'Finish')
      assert.isFalse(finish.measured)
      assert.strictEqual(finish.usage.outputTokens, 2)
      const report = yield* kernel.invoke(usageReport, { groupBy: 'model' })
      assert.strictEqual(report.groups[0]?.estimatedCalls, 1)
    }),
  )

  it.effect('the request log names why each call ran, how it ended and how long it took, failures included', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([
        scriptedModels({ price, turns: [{ text: ['a', 'b'], usage: { inputTokens: 10, outputTokens: 2 } }, { fail: 'rate-limited' }] }),
      ])
      yield* collect(kernel, { ...ask('scripted/default', 'hi'), purpose: 'compaction' })
      yield* Effect.flip(collect(kernel, ask('scripted/default', 'again')))
      const log = yield* kernel.invoke(usageRequests, {})
      assert.deepStrictEqual(log.outcomes, { succeeded: 1, failed: 1, aborted: 0 })
      assert.deepStrictEqual(
        log.requests.map(entry => [entry.outcome, entry.purpose, entry.reason, entry.durationMs === null, entry.ttftMs === null, entry.inputTokens]),
        [
          // Newest first. The failure streamed nothing, so it has a duration and no time to first token.
          ['failed', 'other', 'rate-limited', false, true, 0],
          ['succeeded', 'compaction', 'stop', false, false, 10],
        ],
      )
      const failed = yield* kernel.invoke(usageRequests, { outcome: 'failed' })
      assert.deepStrictEqual(
        failed.requests.map(entry => entry.model),
        ['scripted/default'],
      )
      assert.strictEqual(failed.total, 2, 'the counts ignore the outcome filter: they are the status chips')
    }),
  )

  it.effect('configured prices override the provider default', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([scriptedModels({ price, turns: [{ text: ['a'], usage: { inputTokens: 1_000_000, outputTokens: 0 } }] })], {
        prices: { 'scripted/default': { inputPerMillion: 1_000_000, outputPerMillion: 0 } },
      })
      const parts = yield* collect(kernel, ask('scripted/default', 'hi'))
      const finish = parts.at(-1)
      assert(finish?._tag === 'Finish')
      assert.strictEqual(finish.costMicros, 1_000_000)
    }),
  )
})

describe('fallback chains', () => {
  const chain: ModelsSettings = { fallbacks: [['primary/m', 'backup/m']] }

  it.effect('a retryable failure moves to the next model; the span says from where and why', () =>
    Effect.gen(function* () {
      const { spans, tracer } = recordingTracer()
      const kernel = yield* modelsKernel(
        [
          scriptedModels({ provider: 'primary', models: ['m'], turns: [{ fail: 'rate-limited' }] }),
          scriptedModels({ provider: 'backup', models: ['m'], turns: [{ text: ['from backup'], usage: { inputTokens: 5, outputTokens: 2 } }] }),
        ],
        chain,
      )
      const parts = yield* collect(kernel, ask('primary/m', 'hi')).pipe(Effect.provideService(Tracer.Tracer, tracer))
      assert.strictEqual(textOf(parts), 'from backup')
      const finish = parts.at(-1)
      assert(finish?._tag === 'Finish')
      assert.strictEqual(finish.provider, 'backup')
      assert.strictEqual(finish.model, 'backup/m')

      const span = spans.find(entry => entry.name === 'models fallback')
      assert.strictEqual(span?.attributes.get('fallback.from'), 'primary/m')
      assert.strictEqual(span?.attributes.get('fallback.reason'), 'rate-limited')
      assert.strictEqual(span?.attributes.get('model.provider'), 'backup')
      assert.deepStrictEqual(
        spans.filter(entry => entry.name === 'model call').map(entry => entry.attributes.get('model.provider')),
        ['primary', 'backup'],
      )

      // The failed attempt is a request too: it costs nothing and the request log says why it failed.
      const report = yield* kernel.invoke(usageReport, { groupBy: 'model' })
      assert.deepStrictEqual(
        report.groups.map(group => [group.key, group.calls, group.outputTokens]),
        [
          ['backup/m', 1, 2],
          ['primary/m', 1, 0],
        ],
      )
      const failed = yield* kernel.invoke(usageRequests, { outcome: 'failed' })
      assert.deepStrictEqual(
        failed.requests.map(entry => [entry.model, entry.reason]),
        [['primary/m', 'rate-limited']],
      )
    }),
  )

  it.effect("a request's own routes (an agent's model and fallbacks) move on without any models.fallbacks chain, and win over one", () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel(
        [
          scriptedModels({ provider: 'primary', models: ['m'], turns: [{ fail: 'rate-limited' }, { fail: 'rate-limited' }] }),
          scriptedModels({ provider: 'middle', models: ['m'], turns: [{ text: ['unused'] }] }),
          scriptedModels({ provider: 'backup', models: ['m'], turns: [{ text: ['from the agent route'] }, { text: ['again'] }] }),
        ],
        { fallbacks: [['primary/m', 'middle/m']] },
      )
      const routed: ModelRequest = { ...ask('primary/m', 'hi'), routes: [{ model: 'primary/m' }, { model: 'backup/m' }] }
      const parts = yield* collect(kernel, routed)
      assert.strictEqual(textOf(parts), 'from the agent route')
      const finish = parts.at(-1)
      assert(finish?._tag === 'Finish')
      assert.deepStrictEqual(finish.fallbackFrom, { model: 'primary/m', reason: 'rate-limited' })
      const bare = yield* modelsKernel([
        scriptedModels({ provider: 'primary', models: ['m'], turns: [{ fail: 'rate-limited' }] }),
        scriptedModels({ provider: 'backup', models: ['m'], turns: [{ text: ['no chain needed'] }] }),
      ])
      assert.strictEqual(textOf(yield* collect(bare, routed)), 'no chain needed')
    }),
  )

  it.effect('overloaded and 5xx are retryable too', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel(
        [
          scriptedModels({ provider: 'primary', models: ['m'], turns: [{ fail: 'overloaded' }] }),
          scriptedModels({ provider: 'middle', models: ['m'], turns: [{ fail: 'server' }] }),
          scriptedModels({ provider: 'backup', models: ['m'], turns: [{ text: ['third time'] }] }),
        ],
        { fallbacks: [['primary/m', 'middle/m', 'backup/m']] },
      )
      assert.strictEqual(textOf(yield* collect(kernel, ask('primary/m', 'hi'))), 'third time')
    }),
  )

  it.effect('a provider with no usable account moves to the next route, even one no account is pinned for', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([deepseekProvider(), scriptedModels({ provider: 'backup', models: ['m'], turns: [{ text: ['from backup'] }] })])
      const routed: ModelRequest = { ...ask('deepseek/deepseek-chat', 'hi'), routes: [{ model: 'deepseek/deepseek-chat' }, { model: 'backup/m' }] }
      const parts = yield* collect(kernel, routed)
      assert.strictEqual(textOf(parts), 'from backup')
      const finish = parts.at(-1)
      assert(finish?._tag === 'Finish')
      assert.deepStrictEqual(finish.fallbackFrom, { model: 'deepseek/deepseek-chat', reason: 'missing-account' })
    }),
  )

  it.effect('a non-retryable failure does not fall back', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel(
        [
          scriptedModels({ provider: 'primary', models: ['m'], turns: [{ fail: 'auth' }] }),
          scriptedModels({ provider: 'backup', models: ['m'], turns: [{ text: ['unused'] }] }),
        ],
        chain,
      )
      const error = yield* Effect.flip(collect(kernel, ask('primary/m', 'hi')))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'auth')
      assert.strictEqual(error.provider, 'primary')
    }),
  )

  it.effect('a stream that already emitted parts fails instead of mixing two answers', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel(
        [
          scriptedModels({ provider: 'primary', models: ['m'], turns: [{ text: ['half'], failAfterParts: 'server' }] }),
          scriptedModels({ provider: 'backup', models: ['m'], turns: [{ text: ['unused'] }] }),
        ],
        chain,
      )
      const error = yield* Effect.flip(collect(kernel, ask('primary/m', 'hi')))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'server')
    }),
  )

  it.effect('the last model failing surfaces its error', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel(
        [
          scriptedModels({ provider: 'primary', models: ['m'], turns: [{ fail: 'rate-limited' }] }),
          scriptedModels({ provider: 'backup', models: ['m'], turns: [{ fail: 'overloaded' }] }),
        ],
        chain,
      )
      const error = yield* Effect.flip(collect(kernel, ask('primary/m', 'hi')))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.provider, 'backup')
      assert.strictEqual(error.reason, 'overloaded')
    }),
  )

  // A request may name its own routes (an agent's fallbacks), so `fallback` is always in the plan; a request without
  // any goes straight through it to the provider.
  it.effect('without a chain the plan is metering, the routes pass-through and the provider', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([scriptedModels({ turns: [] })])
      const plan = yield* kernel.explain(modelsInvoke, undefined, ask('scripted/default', 'x'))
      assert.deepStrictEqual(
        plan.steps.map(step => step.contribution),
        ['models/fallback', 'models/usage', 'models-scripted/call'],
      )
    }),
  )
})

describe('default reasoning effort', () => {
  it.effect('models.reasoningEfforts fills the effort per exact model id or provider; a request wins over both', () =>
    Effect.gen(function* () {
      const seen: Array<string | undefined> = []
      const turns = [
        (request: ModelRequest) => {
          seen.push(request.reasoningEffort)
          return { text: ['ok'] }
        },
      ]
      const kernel = yield* modelsKernel(
        [
          scriptedModels({ provider: 'primary', models: ['m'], turns, repeat: true }),
          scriptedModels({ provider: 'backup', models: ['m'], turns, repeat: true }),
          scriptedModels({ provider: 'other', models: ['m'], turns, repeat: true }),
        ],
        { reasoningEfforts: { 'primary/m': 'high', backup: 'low' } },
      )
      yield* collect(kernel, ask('primary/m', 'hi'))
      yield* collect(kernel, ask('backup/m', 'hi'))
      yield* collect(kernel, { ...ask('primary/m', 'hi'), reasoningEffort: 'medium' })
      yield* collect(kernel, ask('other/m', 'hi'))
      assert.deepStrictEqual(seen, ['high', 'low', 'medium', undefined])
    }),
  )

  it.effect('each model in a fallback chain gets its own default', () =>
    Effect.gen(function* () {
      const seen: Array<{ readonly model: string; readonly effort: string | undefined }> = []
      const kernel = yield* modelsKernel(
        [
          scriptedModels({ provider: 'primary', models: ['m'], turns: [{ fail: 'rate-limited' }] }),
          scriptedModels({
            provider: 'backup',
            models: ['m'],
            turns: [
              (request: ModelRequest) => {
                seen.push({ model: request.model, effort: request.reasoningEffort })
                return { text: ['from backup'] }
              },
            ],
          }),
        ],
        { reasoningEfforts: { 'primary/m': 'high', backup: 'low' }, fallbacks: [['primary/m', 'backup/m']] },
      )
      assert.strictEqual(textOf(yield* collect(kernel, ask('primary/m', 'hi'))), 'from backup')
      assert.deepStrictEqual(seen, [{ model: 'backup/m', effort: 'low' }])
    }),
  )
})

describe('models.list', () => {
  it.effect('lists every provider catalog with availability and price, filterable by provider', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([scriptedModels({ price, models: ['a', 'b'], turns: [] }), anthropicProvider(), deepseekProvider()], {
        accounts: [{ id: 'work', provider: 'deepseek', apiKey: 'secret:DEEPSEEK_API_KEY' }],
      })
      const all = yield* kernel.invoke(modelsList, {})
      const byId = new Map(all.map(model => [model.id, model]))
      assert.isTrue(byId.get('scripted/a')?.available)
      assert.deepStrictEqual(byId.get('scripted/b')?.price, price)
      assert.isFalse(byId.get('anthropic/claude-sonnet-4-5')?.available)
      assert.isTrue(byId.get('deepseek/deepseek-chat')?.available)
      const onlyDeepseek = yield* kernel.invoke(modelsList, { provider: 'deepseek' })
      assert.isTrue(onlyDeepseek.every(model => model.provider === 'deepseek'))
      assert.isAbove(onlyDeepseek.length, 0)
    }),
  )
})

describe('models.recommend', () => {
  it.effect('picks the cheapest available real model; fallbacks come last', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([scriptedModels({ turns: [] }), offlineModels(), anthropicProvider(), deepseekProvider()], {
        accounts: [
          { id: 'a', provider: 'anthropic', apiKey: 'secret:ANTHROPIC' },
          { id: 'd', provider: 'deepseek', apiKey: 'secret:DEEPSEEK' },
        ],
      })
      const listed = yield* kernel.invoke(modelsList, {})
      const cheapest = listed
        .filter(model => model.available && model.price !== null && model.provider !== 'scripted' && model.provider !== 'offline')
        .toSorted(
          (left, right) =>
            (left.price?.inputPerMillion ?? 0) +
            (left.price?.outputPerMillion ?? 0) -
            (right.price?.inputPerMillion ?? 0) -
            (right.price?.outputPerMillion ?? 0),
        )[0]
      const pick = yield* kernel.invoke(modelsRecommend, {})
      assert.isFalse(pick.fallback)
      assert.isTrue(pick.usable)
      assert.strictEqual(pick.recommended, cheapest?.id)
      assert.strictEqual(pick.choices[0], pick.recommended)
      assert.deepStrictEqual(pick.choices.slice(-2), ['scripted/default', 'offline/default'])
    }),
  )

  it.effect('a scripted model answers a real prompt without an account, so it is usable though not a priced model', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([scriptedModels({ turns: [] }), offlineModels()])
      const pick = yield* kernel.invoke(modelsRecommend, {})
      assert.deepInclude(pick, { recommended: 'scripted/default', fallback: true, usable: true })
    }),
  )

  it.effect('a live install with no account recommends nothing and never offers the offline demo', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([anthropicProvider()])
      const pick = yield* kernel.invoke(modelsRecommend, {})
      assert.deepInclude(pick, { recommended: null, fallback: true, usable: false, choices: [] })
      assert.include(pick.reason, 'add an account')
      assert.notInclude(pick.reason, 'offline')
    }),
  )

  it.effect('the test-only offline demo, when a harness loads it, answers how to add an account every time', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([offlineModels(), anthropicProvider()])
      const pick = yield* kernel.invoke(modelsRecommend, {})
      assert.deepInclude(pick, { recommended: 'offline/default', fallback: true, usable: false, choices: ['offline/default'] })
      assert.include(pick.reason, 'notre setup')
      // The reply is what a first-time user reads: it must name the two commands that recover, and not enumerate
      // providers the machine may not have (`notre models recommend` answers which ones are there).
      for (const _ of [1, 2]) {
        const reply = textOf(yield* collect(kernel, ask('offline/default', 'hi')))
        assert.include(reply, 'offline fallback answering')
        assert.include(reply, '`notre setup`')
        assert.include(reply, '`notre models recommend`')
        assert.notInclude(reply, 'OpenCode')
      }
    }),
  )
})

describe('models.account', () => {
  it.effect('the settings choose the first account for the provider; a request can pin another one by id', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([deepseekProvider()], {
        accounts: [
          { id: 'personal', provider: 'deepseek', apiKey: 'secret:DS_PERSONAL' },
          { id: 'work', provider: 'deepseek', apiKey: 'secret:DS_WORK' },
          { id: 'other', provider: 'openai', apiKey: 'secret:OPENAI' },
        ],
      })
      const chosen = yield* kernel.invoke(modelsAccount, { provider: 'deepseek', model: 'deepseek/deepseek-chat' })
      assert.strictEqual(chosen?.id, 'personal')
      assert.strictEqual((yield* kernel.invoke(modelsAccount, { provider: 'deepseek', model: 'deepseek/deepseek-chat', account: 'work' }))?.id, 'work')
      // An id of another provider's account never pays for this one.
      assert.isNull(yield* kernel.invoke(modelsAccount, { provider: 'deepseek', model: 'deepseek/deepseek-chat', account: 'other' }))
      assert.isNull(yield* kernel.invoke(modelsAccount, { provider: 'anthropic', model: 'anthropic/claude-sonnet-4-5' }))
    }),
  )

  it.effect('a call pinned to an unknown account fails with missing-account and the way to configure one', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([deepseekProvider()], { accounts: [{ id: 'personal', provider: 'deepseek', apiKey: 'secret:DS_PERSONAL' }] })
      const error = yield* Effect.flip(collect(kernel, { ...ask('deepseek/deepseek-chat', 'hi'), account: 'nope' }))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'missing-account')
      assert.match(error.message, /models\.accounts/)
    }),
  )
})
