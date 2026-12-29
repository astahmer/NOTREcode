import { describe, expect, it } from '@effect/vitest'
import { defaultDeviceCockpitSettings } from '../../../src/domain/device-settings.ts'
import { initialDeviceCockpitState } from '../../../src/domain/device-state.ts'
import {
  pendingWordOf,
  projectAccessRows,
  resetProjectAccess,
  setProjectAccess,
  toolPlanEntry,
  toolProgressOf,
} from '../../../src/ui/settings/device-settings-model.ts'

describe('device settings model', () => {
  it('lists known projects first and keeps overrides for projects no longer listed, with inherited or overridden state', () => {
    const settings = {
      ...defaultDeviceCockpitSettings,
      useDevices: true,
      agentAccess: false,
      projectAgentAccess: { '/work/b': true, '/work/gone': false },
    }
    const rows = projectAccessRows(settings, [
      { path: '/work/a', name: 'Work A' },
      { path: '/work/b', name: 'Work B' },
      { path: '/work/a', name: 'Duplicate' },
      { path: '/work/blank', name: ' ' },
    ])
    expect(rows).toEqual([
      { path: '/work/a', name: 'Work A', overridden: false, checked: false },
      { path: '/work/b', name: 'Work B', overridden: true, checked: true },
      { path: '/work/blank', name: '/work/blank', overridden: false, checked: false },
      { path: '/work/gone', name: '/work/gone', overridden: true, checked: false },
    ])
  })

  it('sets and resets one project choice without changing the other choices', () => {
    const original = { '/work/a': false, '/work/b': true }
    const allowed = setProjectAccess(original, '/work/c', true)
    expect(allowed).toEqual({ '/work/a': false, '/work/b': true, '/work/c': true })
    expect(original).toEqual({ '/work/a': false, '/work/b': true })
    const blocked = setProjectAccess(allowed, '/work/c', false)
    expect(blocked['/work/c']).toBe(false)
    expect(resetProjectAccess(blocked, '/work/c')).toEqual({ '/work/a': false, '/work/b': true })
    expect(blocked['/work/c']).toBe(false)
  })

  it('finds a tool in the plan and its progress in the state', () => {
    const plan = {
      tools: [
        { name: 'hub' as const, version: '0.26.1', source: 'https://example.test/hub.tgz', sizeBytes: 1, destination: '/tmp/example/hub', installed: false },
        {
          name: 'agent' as const,
          version: '0.22.0',
          source: 'https://example.test/agent.tgz',
          sizeBytes: 1,
          destination: '/tmp/example/agent',
          installed: true,
        },
        {
          name: 'androidPhoneHelper' as const,
          version: '4.0',
          source: 'https://example.test/phone',
          sizeBytes: 1,
          destination: '/tmp/example/phone',
          installed: false,
        },
      ],
    }
    expect(toolPlanEntry(plan, 'agent')?.version).toBe('0.22.0')
    expect(toolPlanEntry(null, 'hub')).toBeNull()
    expect(toolProgressOf(null, 'hub')).toEqual({ _tag: 'missing' })
    const state = initialDeviceCockpitState()
    expect(toolProgressOf({ ...state, tools: { ...state.tools, hub: { _tag: 'installed' } } }, 'hub')).toEqual({ _tag: 'installed' })
  })

  it('says when the tools are installing or starting, and nothing once running', () => {
    const state = initialDeviceCockpitState()
    expect(pendingWordOf(null, 'hub', false)).toBe('')
    expect(pendingWordOf(state, 'hub', false)).toBe('')
    expect(pendingWordOf({ ...state, service: { state: 'installing', detail: null } }, 'hub', false)).toBe('Installing…')
    expect(pendingWordOf({ ...state, service: { state: 'starting', detail: null } }, 'agent', true)).toBe('Starting…')
    expect(pendingWordOf({ ...state, tools: { ...state.tools, hub: { _tag: 'installing', step: 'Download', percent: 10 } } }, 'hub', false)).toBe('Installing…')
    expect(pendingWordOf({ ...state, service: { state: 'ready', detail: null } }, 'agent', true)).toBe('')
    const agentInstalling = { ...state, tools: { ...state.tools, agent: { _tag: 'installing' as const, step: 'Download', percent: 10 } } }
    expect(pendingWordOf(agentInstalling, 'hub', true)).toBe('')
    expect(pendingWordOf(agentInstalling, 'agent', true)).toBe('Installing…')
    expect(pendingWordOf(agentInstalling, 'agent', false)).toBe('Installing…')
  })
})
