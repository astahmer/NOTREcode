import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { buildDevicePanelParams, DEVICE_PANEL_KIND } from '../../../src/contracts/device-cockpit-panels.ts'
import { ClaimDeviceHeader, ConfigureDeviceHeader, DeviceHeaderButton, DeviceHeaderMessage } from '../../../src/ui/device-header.ts'

describe('DeviceHeader scene', () => {
  it.effect('opens the list panel by its explicit key so one list tab per thread is focused or created beside device tabs', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DeviceHeaderButton, {})
      s.resolve(ConfigureDeviceHeader, DeviceHeaderMessage.Configured({ threadId: 'thread-1' }))
      const button = HtmlLocator.role('button', { name: 'Open Device for this thread' })
      s.expect(button).toExist()
      s.expect(button).toHaveAttribute('data-thread-launcher', DEVICE_PANEL_KIND)
      s.click(button).expectExact(ClaimDeviceHeader.make({ threadId: 'thread-1' }))
      s.resolve(ClaimDeviceHeader, DeviceHeaderMessage.Claimed({ claimed: false })).emitted(
        IslandEvents.RunCommand({
          command: 'panel.open',
          input: { kind: DEVICE_PANEL_KIND, params: { ...buildDevicePanelParams({ threadId: 'thread-1' }) } },
        }),
      )
    }),
  )

  it.effect('docks the thread float without opening the device list', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DeviceHeaderButton, {})
      s.resolve(ConfigureDeviceHeader, DeviceHeaderMessage.Configured({ threadId: 'thread-1' }))
      const button = HtmlLocator.role('button', { name: 'Open Device for this thread' })
      s.click(button).expectExact(ClaimDeviceHeader.make({ threadId: 'thread-1' }))
      s.resolve(ClaimDeviceHeader, DeviceHeaderMessage.Claimed({ claimed: true }))
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('stays hidden when the header has no thread', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DeviceHeaderButton, {})
      s.resolve(ConfigureDeviceHeader, DeviceHeaderMessage.Configured({ threadId: '' }))
      s.expect(HtmlLocator.role('button', { name: 'Open Device for this thread' })).toBeAbsent()
      s.expect(Locator.attr('data-device-header-launcher')).toExist()
    }),
  )
})
