import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { artifactsPlugin } from '@notrecode/artifacts'
import { artifactsPut } from '@notrecode/artifacts/contracts'
import type { EventBus } from '@notrecode/events-bus'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { envSecrets, type ModelRequest, modelsConfig, modelsInvoke, modelsList, modelsPlugin, type ModelsSettings, scriptedModels } from '@notrecode/models'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, FileSystem, Layer, Stream } from 'effect'
import type { Prompt } from 'effect/ai'
import { FetchHttpClient } from 'effect/http'
import { visionLook } from '../src/contracts.ts'
import { visionPlugin } from '../src/index.ts'

const alice = human('alice')
const agent: Invocation = { participant: { id: 'agent:coder', kind: 'agent', onBehalfOf: { id: 'alice', kind: 'human' } }, scope: {}, correlationId: 'turn-1' }
/** A 1×1 transparent PNG. */
const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const lookTool = { name: 'vision_look', description: 'look', parameters: { type: 'object' } }

const filesOf = (prompt: Prompt.Prompt) =>
  prompt.content.flatMap(message => (message.role === 'user' ? message.content.flatMap(part => (part.type === 'file' ? [part.mediaType] : [])) : []))
const textOf = (prompt: Prompt.Prompt) =>
  prompt.content.flatMap(message => (message.role === 'user' ? message.content.flatMap(part => (part.type === 'text' ? [part.text] : [])) : [])).join('\n')

/** What each provider was sent, and the tool names each request carried to the provider layer. */
interface Seen {
  readonly blind: Array<Prompt.Prompt>
  readonly seer: Array<Prompt.Prompt>
  readonly tools: Array<ReadonlyArray<string>>
  readonly efforts: Array<string>
}

type Services = Layer.Success<ReturnType<typeof services>> | EventBus
const services = (database: string, settings: ModelsSettings) =>
  Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: database }), memoryUsageStore, modelsConfig(settings), envSecrets, FetchHttpClient.layer)

/**
 * A kernel with artifacts, a cheap blind model (`blind/coder`), a dearer one with vision (`seer/eye`) and, unless told
 * otherwise, the vision plugin. `prompts` keeps what each provider was sent.
 */
const visionKernel = (options: { readonly vision?: boolean; readonly seer?: boolean; readonly models?: ModelsSettings } = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-vision-' })
    const prompts: Seen = { blind: [], seer: [], tools: [], efforts: [] }
    const context = yield* Layer.build(services(`${dir}/notre.db`, options.models ?? {}))
    const plugins: Array<Plugin<Services>> = [
      threadsPlugin,
      usagePlugin,
      modelsPlugin(),
      scriptedModels({
        provider: 'blind',
        models: ['coder'],
        price: { inputPerMillion: 100_000, outputPerMillion: 100_000 },
        turns: [{ text: ['ok'] }],
        repeat: true,
        onPrompt: prompt => prompts.blind.push(prompt),
      }),
      ...(options.seer === false
        ? []
        : [
            scriptedModels({
              provider: 'seer',
              models: ['eye'],
              vision: true,
              price: { inputPerMillion: 1_000_000, outputPerMillion: 1_000_000 },
              turns: [{ text: ['A settings page titled "AI accounts".'] }],
              repeat: true,
              onPrompt: prompt => prompts.seer.push(prompt),
            }),
          ]),
      artifactsPlugin({ root: `${dir}/artifacts`, baseDir: dir, expose: false, localParticipant: alice.participant }),
      // What reaches the provider layer: the tool names of each request, after every policy around ran.
      definePlugin({
        id: 'probe',
        version: '0.0.0',
        setup: Effect.succeed([
          contribute(modelsInvoke).around({
            name: 'tools-seen',
            band: 'transport',
            wrap: next => request => {
              prompts.tools.push((request.tools ?? []).map(tool => `${request.model}:${tool.name}`))
              prompts.efforts.push(`${request.model}:${request.reasoningEffort ?? 'none'}`)
              return next(request)
            },
          }),
        ]),
      }),
      ...(options.vision === false ? [] : [visionPlugin()]),
    ]
    const kernel = yield* makeKernelWithBus(plugins).pipe(Effect.provideContext(context))
    const image = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'screen.png' }).pipe(withInvocation(alice))

    return { kernel, prompts, image, dir }
  })

const call = (kernel: KernelShape, request: ModelRequest) => Stream.runCollect(kernel.stream(modelsInvoke, request))

describe('vision.look', () => {
  it.live('the cheapest model with vision describes an image, its cost is counted, and the same question is not paid twice', () =>
    Effect.gen(function* () {
      const { kernel, prompts, image } = yield* visionKernel()
      const first = yield* kernel.invoke(visionLook, { image: image.uri })
      assert.strictEqual(first.text, 'A settings page titled "AI accounts".')
      assert.strictEqual(first.model, 'seer/eye', 'the blind model is cheaper but cannot see, so it is never asked')
      assert.isFalse(first.cached)
      assert.isAbove(first.costMicros, 0)
      assert.deepStrictEqual(first.image, { id: image.id, mediaType: 'image/png' })
      assert.lengthOf(prompts.blind, 0)
      assert.deepStrictEqual(filesOf(prompts.seer[0]!), ['image/png'])
      assert.include(textOf(prompts.seer[0]!), 'Every visible text, verbatim')
      assert.deepStrictEqual(prompts.efforts, ['seer/eye:low'], 'a description needs eyes, not thought')

      const again = yield* kernel.invoke(visionLook, { image: image.id })
      assert.isTrue(again.cached)
      assert.strictEqual(again.costMicros, 0)
      assert.lengthOf(prompts.seer, 1, 'a cache hit calls no model')

      const asked = yield* kernel.invoke(visionLook, { image: image.id.slice('sha256:'.length, 'sha256:'.length + 12), question: '  What is the TITLE?' })
      assert.isFalse(asked.cached, 'another question is another look')
      assert.include(textOf(prompts.seer[1]!), 'What is the TITLE?')
      const same = yield* kernel.invoke(visionLook, { image: image.uri, question: 'what is the title?' })
      assert.isTrue(same.cached, 'questions differing only in case and spacing share an answer')

      const usage = yield* kernel.invoke(usageReport, { groupBy: 'model' })
      const seer = usage.groups.find(group => group.key === 'eye')
      assert.strictEqual(seer?.calls, 2)
      assert.strictEqual(seer?.costMicros, first.costMicros + asked.costMicros)
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a file path is stored as an artifact first, and a non-image is refused with what to do', () =>
    Effect.gen(function* () {
      const { kernel, dir } = yield* visionKernel()
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFile(
        `${dir}/shot.png`,
        Uint8Array.from(atob(pngBase64), char => char.charCodeAt(0)),
      )
      const looked = yield* kernel.invoke(visionLook, { image: `${dir}/shot.png` })
      assert.strictEqual(looked.image.mediaType, 'image/png')
      const notes = yield* kernel.invoke(artifactsPut, { text: 'hello', name: 'notes.txt' })
      const refused = yield* Effect.flip(kernel.invoke(visionLook, { image: notes.uri }))
      assert.strictEqual(refused._tag, 'VisionImageUnreadable')
      assert.include(refused._tag === 'VisionImageUnreadable' ? refused.hint : '', 'PNG, JPEG, GIF or WebP')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('with no model that reads images, the refusal says how to get one', () =>
    Effect.gen(function* () {
      const { kernel, image } = yield* visionKernel({ seer: false })
      const refused = yield* Effect.flip(kernel.invoke(visionLook, { image: image.uri }))
      assert.strictEqual(refused._tag, 'VisionUnavailable')
      assert.include(refused._tag === 'VisionUnavailable' ? refused.hint : '', 'vision.model')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('models.vision overrides the catalog: a model marked as seeing is the one that looks', () =>
    Effect.gen(function* () {
      const { kernel, prompts, image } = yield* visionKernel({ models: { vision: { 'blind/coder': true } } })
      const listed = yield* kernel.invoke(modelsList, { provider: 'blind' })
      assert.isTrue(listed[0]?.vision)
      const looked = yield* kernel.invoke(visionLook, { image: image.uri })
      assert.strictEqual(looked.model, 'blind/coder')
      assert.deepStrictEqual(filesOf(prompts.blind[0]!), ['image/png'])
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe('only blind models are offered the tool', () => {
  it.live('an agent on a blind model keeps vision_look; one on a model with vision never sees it', () =>
    Effect.gen(function* () {
      const { kernel, prompts } = yield* visionKernel()
      const request = (model: string): ModelRequest => ({ model, messages: [{ role: 'user', content: 'hi' }], tools: [lookTool] })
      yield* call(kernel, request('blind/coder')).pipe(withInvocation(agent))
      yield* call(kernel, request('seer/eye')).pipe(withInvocation(agent))
      assert.deepStrictEqual(prompts.tools, [['blind/coder:vision_look'], []])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('an image sent to a blind model becomes a notice naming vision_look and the artifact; without the plugin it says to switch', () =>
    Effect.gen(function* () {
      const withRef = (uri: string): ModelRequest => ({
        model: 'blind/coder',
        messages: [{ role: 'user', content: 'what is wrong here?', attachments: [{ _tag: 'Ref', uri, mediaType: 'image/png', name: 'screen.png' }] }],
      })
      const withPlugin = yield* visionKernel()
      yield* call(withPlugin.kernel, withRef(withPlugin.image.uri))
      assert.lengthOf(filesOf(withPlugin.prompts.blind[0]!), 0)
      assert.include(textOf(withPlugin.prompts.blind[0]!), `call vision_look with image "${withPlugin.image.id}"`)

      const without = yield* visionKernel({ vision: false })
      yield* call(without.kernel, withRef(without.image.uri))
      assert.notInclude(textOf(without.prompts.blind[0]!), 'vision_look')
      assert.include(textOf(without.prompts.blind[0]!), 'cannot read images')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
