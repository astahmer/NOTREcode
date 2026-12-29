import { describe, expect, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Context, Effect, Layer } from 'effect'
import { deviceCockpitLiveInput } from '../../../src/contracts/operations/live-input.ts'
import { deviceCockpitLiveTicket } from '../../../src/contracts/operations/live-ticket.ts'
import { asDeviceId } from '../../../src/domain/device-values.ts'
import { makeFakeDeviceService } from '../../support/fake-device-service.ts'
import { answerOperation, makeFakeKernelClient } from '../../support/views/testing/fake-kernel-client.ts'
import { createLiveScreenRpc } from '../../../src/ui/device/live-screen-browser.ts'

const okFetch = (chunks: ReadonlyArray<Uint8Array>) => {
  const calls: Array<string> = []
  // SAFETY: the fake answers the one GET openStream makes with a readable stream; fetch's other options are ignored.
  const fetchImpl = (async (input: RequestInfo | URL) => {
    calls.push(String(input))
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(chunk)
          }
          controller.close()
        },
      }),
      { status: 200 },
    )
  }) as typeof fetch
  return { calls, fetch: fetchImpl }
}

describe('createLiveScreenRpc', () => {
  it.effect('asks for a ticket and sends input through the kernel client, and reads the HTTP stream chunks', () =>
    Effect.gen(function* () {
      const service = yield* makeFakeDeviceService()
      yield* service.saveSettings({ useDevices: true })
      yield* service.refresh
      const deviceId = asDeviceId('fake-ios-phone')
      yield* service.open({ threadId: 'thread-1', deviceId, platform: 'ios', openedBy: 'person' })
      const fake = makeFakeKernelClient([
        answerOperation(deviceCockpitLiveTicket, input => service.liveTicket(input)),
        answerOperation(deviceCockpitLiveInput, input => service.liveInput(input)),
      ])
      const services = yield* Effect.scoped(Layer.build(fake.layer))
      const client = Context.get(services, KernelClient)
      const stream = okFetch([new Uint8Array([1, 2]), new Uint8Array([3])])
      const rpc = createLiveScreenRpc(client, stream.fetch)

      const ticket = yield* Effect.promise(() => rpc.requestTicket({ threadId: 'thread-1', deviceId, media: 'h264' }))
      expect(ticket).toMatchObject({ viewerId: expect.any(String), media: 'h264' })
      const ack = yield* Effect.promise(() =>
        rpc.sendInput({
          viewerId: ticket.viewerId,
          batchSeq: 0,
          events: [{ _tag: 'rotate' }],
        }),
      )
      expect(ack).toEqual({ batchSeq: 0 })
      const batches = yield* service.recordedInputBatches
      expect(batches).toEqual([{ viewerId: ticket.viewerId, batchSeq: 0, events: [{ _tag: 'rotate' }] }])
      expect(fake.calls().map(call => call.operation)).toEqual(['deviceCockpit.live.ticket', 'deviceCockpit.live.input'])

      const chunks = yield* Effect.promise(async () => {
        const iterable = await rpc.openStream(ticket.ticket, new AbortController().signal)
        const seen: Array<Uint8Array> = []
        for await (const chunk of iterable) {
          seen.push(chunk)
        }
        return seen
      })
      expect(chunks).toEqual([new Uint8Array([1, 2]), new Uint8Array([3])])
      expect(stream.calls).toEqual([`/plugins/device-cockpit/live?ticket=${encodeURIComponent(ticket.ticket)}`])
    }),
  )

  it.effect('fails the stream promise on a refused HTTP ticket', () =>
    Effect.gen(function* () {
      const service = yield* makeFakeDeviceService()
      const fake = makeFakeKernelClient([answerOperation(deviceCockpitLiveTicket, input => service.liveTicket(input))])
      const services = yield* Effect.scoped(Layer.build(fake.layer))
      const client = Context.get(services, KernelClient)
      // SAFETY: the fake stands in for fetch's one GET in this test and answers 403 without reading its arguments.
      const failingFetch = (async () => new Response('refused', { status: 403 })) as typeof fetch
      const rpc = createLiveScreenRpc(client, failingFetch)
      const failure = yield* Effect.promise(async () => {
        try {
          await rpc.openStream('ticket-1', new AbortController().signal)
          return null
        } catch (error) {
          return error instanceof Error ? error.message : String(error)
        }
      })
      expect(failure).toContain('403')
    }),
  )
})
