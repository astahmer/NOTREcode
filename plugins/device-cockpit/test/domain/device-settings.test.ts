import { describe, expect, it } from '@effect/vitest'
import { applySettingsPatch, decideAgentAccess, defaultDeviceCockpitSettings } from '../../src/domain/device-settings.ts'

describe('device settings', () => {
  it('starts with devices off, agent access off, floating preview on and onboarding not complete', () => {
    expect(defaultDeviceCockpitSettings).toEqual({
      useDevices: false,
      agentAccess: false,
      projectAgentAccess: {},
      autoShowFloating: true,
      onboardingCompleted: false,
    })
  })

  it('switches agent access off when devices go off and marks onboarding complete when devices go on', () => {
    const enabled = applySettingsPatch(defaultDeviceCockpitSettings, { useDevices: true, agentAccess: true })
    expect(enabled).toEqual({
      useDevices: true,
      agentAccess: true,
      projectAgentAccess: {},
      autoShowFloating: true,
      onboardingCompleted: true,
    })
    const disabled = applySettingsPatch(enabled, { useDevices: false, agentAccess: true })
    expect(disabled.useDevices).toBe(false)
    expect(disabled.agentAccess).toBe(false)
    expect(disabled.onboardingCompleted).toBe(true)
    expect(applySettingsPatch(enabled, { autoShowFloating: false }).autoShowFloating).toBe(false)
    expect(applySettingsPatch(enabled, { projectAgentAccess: { '/work/a': false } }).projectAgentAccess).toEqual({ '/work/a': false })
  })

  it('clears true project choices when devices go off and keeps false choices refused after turning on again', () => {
    const on = applySettingsPatch(defaultDeviceCockpitSettings, {
      useDevices: true,
      agentAccess: true,
      projectAgentAccess: { '/work/a': true, '/work/b': false },
    })
    const off = applySettingsPatch(on, { useDevices: false })
    expect(off.agentAccess).toBe(false)
    expect(off.projectAgentAccess).toEqual({ '/work/b': false })
    const again = applySettingsPatch(off, { useDevices: true })
    expect(again.agentAccess).toBe(false)
    expect(decideAgentAccess(again, '/work/a')).toEqual({ allowed: false, reason: 'agent-access-off' })
    expect(decideAgentAccess(again, '/work/b')).toEqual({ allowed: false, reason: 'agent-access-off' })
    const yes = applySettingsPatch(again, { agentAccess: true })
    expect(decideAgentAccess(yes, '/work/a')).toEqual({ allowed: true })
    expect(decideAgentAccess(yes, '/work/b')).toEqual({ allowed: false, reason: 'agent-access-off' })
  })

  it('decides agent access from devices, the project choice and the general switch', () => {
    expect(decideAgentAccess(defaultDeviceCockpitSettings, '/work/a')).toEqual({ allowed: false, reason: 'devices-off' })
    const enabled = applySettingsPatch(defaultDeviceCockpitSettings, { useDevices: true, agentAccess: true })
    expect(decideAgentAccess(enabled, '/work/a')).toEqual({ allowed: true })
    expect(decideAgentAccess(applySettingsPatch(enabled, { agentAccess: false }), '/work/a')).toEqual({
      allowed: false,
      reason: 'agent-access-off',
    })
    const withProjects = applySettingsPatch(enabled, { projectAgentAccess: { '/work/a': false, '/work/b': true } })
    expect(decideAgentAccess(withProjects, '/work/a')).toEqual({ allowed: false, reason: 'agent-access-off' })
    expect(decideAgentAccess(withProjects, '/work/b')).toEqual({ allowed: true })
    expect(decideAgentAccess(withProjects, '/work/c')).toEqual({ allowed: true })
    expect(decideAgentAccess(withProjects, null)).toEqual({ allowed: false, reason: 'unknown-project' })
    const generalOff = applySettingsPatch(withProjects, { agentAccess: false })
    expect(decideAgentAccess(generalOff, '/work/b')).toEqual({ allowed: true })
    expect(decideAgentAccess(generalOff, '/work/c')).toEqual({ allowed: false, reason: 'agent-access-off' })
    expect(decideAgentAccess(generalOff, null)).toEqual({ allowed: false, reason: 'unknown-project' })
  })
})
