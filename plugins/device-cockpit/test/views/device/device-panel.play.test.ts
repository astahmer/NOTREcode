import type { Component } from '@effect/ui'
import { HtmlLocator, HtmlPlay } from '@effect/ui/html/testing'
import { TestHost } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Layer, Stream } from 'effect'
import { IslandEvents, IslandInstance, IslandParams } from '@notrecode/web-plugin'
import type { KernelClient } from '@notrecode/web-plugin/client'
import { deviceCockpitSettingsRead } from '../../../src/contracts/operations/settings.ts'
import { deviceCockpitStateWatch } from '../../../src/contracts/operations/state.ts'
import { deviceCockpitToolsPlan } from '../../../src/contracts/operations/tools.ts'
import { defaultDeviceCockpitSettings } from '../../../src/domain/device-settings.ts'
import { answerOperation, makeFakeKernelClient, streamOperation } from '../../support/views/testing/fake-kernel-client.ts'
import { androidAvd, androidSerial, iosPhone, readyState, sessionOf, targetParams } from '../../support/views/testing/device-fixtures.ts'
import { DevicePanel } from '../../../src/ui/device-panel.ts'
import { DEVICE_FLOATING_REQUEST_EVENT, decodeDeviceFloatingRequest } from '../../../src/ui/device/device-floating-requests.ts'
import type { DeviceFloatingRequest } from '../../../src/ui/device/device-floating-requests.ts'

type ProvidedPanel =
  typeof DevicePanel extends Component.Component<infer Name, infer Props, infer Model, infer Msg, infer Events, infer _R, infer V, infer L, infer Sl>
    ? Component.Component<Name, Props, Model, Msg, Events, IslandParams | KernelClient, V, L, Sl>
    : never

// oxlint-disable-next-line antislop/no-passthrough-variable -- the panel's dependencies widen to what the play host provides, and the alias names that widened component type.
const Panel: ProvidedPanel = DevicePanel

describe('DevicePanel play', () => {
  it('runs the docked request from the provided panel when it shows a device', async () => {
    const target = new EventTarget()
    const received: Array<DeviceFloatingRequest> = []
    target.addEventListener(DEVICE_FLOATING_REQUEST_EVENT, event => {
      if (!('detail' in event)) {
        return
      }
      const request = decodeDeviceFloatingRequest(event.detail)
      if (request !== null) {
        received.push(request)
      }
    })
    // SAFETY: the page test installs a Node EventTarget as globalThis.window for the run and restores the own property afterwards.
    const holder = globalThis as { window?: unknown }
    const hadWindow = Object.hasOwn(globalThis, 'window')
    const previousWindow = holder.window
    holder.window = target
    const state = readyState({
      revision: 1,
      sessions: [sessionOf({ threadId: 'thread-1', deviceId: iosPhone, platform: 'ios' })],
    })
    const kernel = makeFakeKernelClient([
      streamOperation(deviceCockpitStateWatch, () => Stream.concat(Stream.make(state), Stream.never)),
      answerOperation(deviceCockpitSettingsRead, () => Effect.succeed(defaultDeviceCockpitSettings)),
      answerOperation(deviceCockpitToolsPlan, () => Effect.succeed({ tools: [] })),
    ])
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* HtmlPlay.make(Panel, {})
            yield* TestHost.settle
            expect(received).toContainEqual({
              _tag: 'docked',
              threadId: 'thread-1',
              platform: 'ios',
              deviceId: iosPhone,
            })
          }),
        ).pipe(Effect.provide(Layer.mergeAll(TestHost.layer(), Layer.succeed(IslandParams, targetParams('thread-1', 'ios', iosPhone)), kernel.layer))),
      )
    } finally {
      if (hadWindow) {
        holder.window = previousWindow
      } else {
        delete holder.window
      }
    }
  })

  it('floats the shown device from the rail menu with its session identity and closes this Device tab', async () => {
    const target = new EventTarget()
    const received: Array<DeviceFloatingRequest> = []
    target.addEventListener(DEVICE_FLOATING_REQUEST_EVENT, event => {
      if (!('detail' in event)) {
        return
      }
      const request = decodeDeviceFloatingRequest(event.detail)
      if (request !== null) {
        received.push(request)
      }
    })
    // SAFETY: the page test installs a Node EventTarget as globalThis.window for the run and restores the own property afterwards.
    const holder = globalThis as { window?: unknown }
    const hadWindow = Object.hasOwn(globalThis, 'window')
    const previousWindow = holder.window
    holder.window = target
    const state = readyState({
      revision: 1,
      devices: readyState().devices.map(device =>
        device.platform === 'android' && !device.physical ? { ...device, id: androidSerial, booted: true } : device,
      ),
      sessions: [sessionOf({ threadId: 'thread-1', deviceId: androidSerial, platform: 'android', openedAs: androidAvd })],
    })
    const kernel = makeFakeKernelClient([
      streamOperation(deviceCockpitStateWatch, () => Stream.concat(Stream.make(state), Stream.never)),
      answerOperation(deviceCockpitSettingsRead, () => Effect.succeed(defaultDeviceCockpitSettings)),
      answerOperation(deviceCockpitToolsPlan, () => Effect.succeed({ tools: [] })),
    ])
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const play = yield* HtmlPlay.make(Panel, {})
            yield* TestHost.settle
            yield* play.click(HtmlLocator.role('button', { name: 'More device actions' }))
            yield* play.click(HtmlLocator.role('menuitem', { name: 'Float device over chat' }))
            yield* TestHost.settle
            expect(received).toContainEqual({
              _tag: 'float',
              threadId: 'thread-1',
              platform: 'android',
              deviceId: androidAvd,
              name: 'Fake Pixel AVD',
              version: 'Fake Android 1.0',
            })
            expect(play.root.emitted).toContainEqual(IslandEvents.RunCommand({ command: 'tab.close', input: { panel: 'p17' } }))
          }),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              TestHost.layer(),
              Layer.succeed(IslandParams, targetParams('thread-1', 'android', androidSerial)),
              Layer.succeed(IslandInstance, { id: 'p17' }),
              kernel.layer,
            ),
          ),
        ),
      )
    } finally {
      if (hadWindow) {
        holder.window = previousWindow
      } else {
        delete holder.window
      }
    }
  })
})
