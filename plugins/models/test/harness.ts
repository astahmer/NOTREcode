import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { type Plugin } from '@notrecode/kernel/plugin'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { Effect, Layer, Stream, Tracer } from 'effect'
import { FetchHttpClient, type HttpClient } from 'effect/http'
import { modelsConfig } from '../src/config.ts'
import { type ModelPart, type ModelRequest, modelsInvoke } from '../src/contracts.ts'
import { type ModelsSettings } from '../src/settings.ts'
import { modelsPlugin } from '../src/models-plugin.ts'
import { envSecrets } from '../src/secrets.ts'

export const recordingTracer = () => {
  const spans: Array<Tracer.NativeSpan> = []
  const tracer = Tracer.make({
    span: options => {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    },
  })
  return { spans, tracer }
}

/**
 * The models plugin and providers over the named services: the real defaults, including the retry wrapper the settings
 * turn on. Tests that must not wait use `modelsKernel` below.
 */
export const modelsKernelWith = (providers: ReadonlyArray<Plugin<HttpClient.HttpClient>>, settings: ModelsSettings = {}) =>
  makeKernel([usagePlugin, modelsPlugin(), ...providers]).pipe(
    Effect.provide(Layer.mergeAll(memoryUsageStore, modelsConfig(settings), envSecrets, FetchHttpClient.layer)),
  )

/**
 * The shared kernel: the same plugin and providers, with `models.retry` off. A retry sleeps, and these tests run on the
 * real clock, so a test that exercises one opts in through `modelsKernelWith` and `TestClock` (`retry.test.ts`).
 */
export const modelsKernel = (providers: ReadonlyArray<Plugin<HttpClient.HttpClient>>, settings: ModelsSettings = {}) =>
  modelsKernelWith(providers, { retry: { retries: 0 }, ...settings })

export const collect = (kernel: KernelShape, request: ModelRequest) =>
  Effect.map(Stream.runCollect(kernel.stream(modelsInvoke, request)), Array.from<ModelPart>)

export const ask = (model: string, text: string): ModelRequest => ({ model, messages: [{ role: 'user', content: text }] })

export const textOf = (parts: ReadonlyArray<ModelPart>) => parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join('')
