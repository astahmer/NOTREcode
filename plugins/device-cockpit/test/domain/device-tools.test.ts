import { describe, expect, it } from '@effect/vitest'
import { Schema } from 'effect'
import { deviceCockpitToolsInstall } from '../../src/contracts/operations/tools.ts'
import { DeviceToolFailureCodeValues, DeviceToolProgress, deviceToolFailure, deviceToolNames, deviceToolSpecs } from '../../src/domain/device-tools.ts'

describe('device tools', () => {
  it('names the three outside tools with exact versions and sources', () => {
    expect(deviceToolNames).toEqual(['hub', 'agent', 'androidPhoneHelper'])
    expect(deviceToolSpecs.hub.version).toBe('0.26.1')
    expect(deviceToolSpecs.agent.version).toBe('0.22.0')
    expect(deviceToolSpecs.androidPhoneHelper.version).toBe('4.0')
    expect(deviceToolSpecs.androidPhoneHelper.checksumSha256).toBe('84924bd564a1eb6089c872c7521f968058977f91f5ff02514a8c74aff3210f3a')
    for (const name of deviceToolNames) {
      expect(deviceToolSpecs[name].source).toMatch(/^https:\/\//u)
      expect(deviceToolSpecs[name].sizeBytes).toBeGreaterThan(0)
      expect(deviceToolSpecs[name].folder.length).toBeGreaterThan(0)
      expect(deviceToolSpecs[name].entry.length).toBeGreaterThan(0)
    }
  })

  it('describes each failure code with a message and a hint for a person', () => {
    const decode = Schema.decodeUnknownSync(DeviceToolProgress)
    const messages = new Set<string>()
    for (const code of DeviceToolFailureCodeValues) {
      const failure = deviceToolFailure('hub', code)
      expect(failure._tag).toBe('failed')
      expect(failure.code).toBe(code)
      expect(failure.message.length).toBeGreaterThan(0)
      expect(failure.hint.length).toBeGreaterThan(0)
      expect(decode(failure)).toEqual(failure)
      messages.add(failure.message)
    }
    expect(messages.size).toBe(DeviceToolFailureCodeValues.length)
  })

  it('installs only when confirm is the literal true', () => {
    const decode = Schema.decodeUnknownSync(deviceCockpitToolsInstall.input)
    expect(decode({ tool: 'hub', confirm: true })).toEqual({ tool: 'hub', confirm: true })
    expect(() => decode({ tool: 'hub', confirm: false })).toThrow()
    expect(() => decode({ tool: 'hub' })).toThrow()
  })
})
