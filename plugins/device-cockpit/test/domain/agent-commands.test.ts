import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { agentOpenGuide } from '../../src/domain/agent-guide.ts'
import {
  appendAgentInstructionDocument,
  agentInstructionPath,
  agentInstructionsText,
  agentInstructionTools,
  buildAgentInstructionDocument,
  resolveAgentInstructionDocument,
  shortContentHash,
} from '../../src/domain/agent-instructions.ts'
import {
  agentBoundArguments,
  agentCallDeviceOpenMessage,
  agentDeviceCommandMessage,
  agentManagedCommandMessage,
  agentSessionName,
} from '../../src/domain/agent-launch.ts'
import { renderAgentDecisionModule } from '../../src/server/agent-launcher-script.ts'
import { loadAgentDecisionModule } from '../support/agent-runtime-modules.ts'
import { defaultDeviceCockpitSettings } from '../../src/domain/device-settings.ts'
import type { Device } from '../../src/domain/device-values.ts'
import { asDeviceId } from '../../src/domain/device-values.ts'

const bound = agentBoundArguments({
  deviceId: 'sim-udid-1',
  platform: 'ios',
  configPath: '/tmp/data/agent/targets/cockpit-1/config.json',
  session: 'cockpit-1',
})

const decisionModule = await loadAgentDecisionModule(renderAgentDecisionModule({ bound }))
const flagsOf = (args: ReadonlyArray<string>): ReadonlyArray<string> => args.filter(token => token.startsWith('--'))

describe('agent invocation decisions', () => {
  it('injects the bound device, config and session after the command arguments and before a separator', () => {
    const decision = decisionModule.decideAgentInvocation(['snapshot', '-i'])
    expect(decision).toEqual({
      kind: 'run',
      command: 'snapshot',
      args: ['snapshot', '-i', '--platform', 'ios', '--udid', 'sim-udid-1', '--config', bound[2]?.value, '--session', 'cockpit-1'],
    })
    const separated = decisionModule.decideAgentInvocation(['press', '@e3', '--', '--settle'])
    expect(separated.kind).toBe('run')
    if (separated.kind === 'run') {
      const separator = separated.args.indexOf('--')
      expect(separated.args.slice(separator)).toEqual(['--', '--settle'])
      expect(separated.args.slice(0, separator)).toEqual([
        'press',
        '@e3',
        '--platform',
        'ios',
        '--udid',
        'sim-udid-1',
        '--config',
        bound[2]?.value,
        '--session',
        'cockpit-1',
      ])
    }
  })

  it('lets an agent override a bound flag with its own value', () => {
    const decision = decisionModule.decideAgentInvocation(['open', 'com.example.app', '--platform', 'ios', '--udid', 'other'])
    expect(decision.kind).toBe('run')
    if (decision.kind === 'run') {
      expect(decision.args.filter((token, index, all) => all[index - 1] === '--platform' || all[index - 1] === '--udid')).toEqual(['ios', 'other'])
      expect(decision.args.filter(token => token === '--platform')).toHaveLength(1)
      expect(decision.args.filter(token => token === '--udid')).toHaveLength(1)
      expect(decision.args).toContain('--config')
      expect(decision.args).toContain('--session')
    }
  })

  it('passes informational invocations through untouched and finds the command past value flags', () => {
    expect(decisionModule.parseAgentCommand(['--platform', 'ios', 'snapshot', '-i'])).toEqual({ command: 'snapshot', informational: false })
    expect(decisionModule.parseAgentCommand(['--version'])).toEqual({ command: null, informational: true })
    expect(decisionModule.parseAgentCommand(['help', 'open'])).toEqual({ command: 'help', informational: true })
    expect(decisionModule.parseAgentCommand(['open', '--help'])).toEqual({ command: 'open', informational: true })
    expect(decisionModule.parseAgentCommand([])).toEqual({ command: null, informational: true })
    expect(decisionModule.decideAgentInvocation(['--help'])).toEqual({ kind: 'pass-through', args: ['--help'] })
    expect(decisionModule.decideAgentInvocation(['open', 'app', '-h'])).toEqual({ kind: 'pass-through', args: ['open', 'app', '-h'] })
    expect(decisionModule.decideAgentInvocation(['--version'])).toEqual({ kind: 'pass-through', args: ['--version'] })
  })

  it('refuses the managed commands and device, and keeps the config/session rule for cdp', () => {
    for (const command of ['connect', 'disconnect', 'auth', 'daemon']) {
      expect(decisionModule.decideAgentInvocation([command])).toEqual({ kind: 'refuse', message: agentManagedCommandMessage(command) })
    }
    expect(decisionModule.decideAgentInvocation(['device', 'status'])).toEqual({ kind: 'refuse', message: agentDeviceCommandMessage() })
    expect(decisionModule.decideAgentInvocation(['cdp', 'list'])).toEqual({ kind: 'refuse', message: agentCallDeviceOpenMessage })
    const cdp = decisionModule.decideAgentInvocation(['cdp', 'list', '--config', '/tmp/custom.json', '--session', 'mine'])
    expect(cdp.kind).toBe('run')
    if (cdp.kind === 'run') {
      expect(cdp.args).toEqual(['cdp', 'list', '--config', '/tmp/custom.json', '--session', 'mine'])
    }
    const connection = decisionModule.decideAgentInvocation(['connection', 'status'])
    expect(connection.kind).toBe('run')
    if (connection.kind === 'run') {
      expect(flagsOf(connection.args)).toEqual(['--config', '--session'])
    }
  })

  it('reads a flag value only before a separator and names sessions from the thread and device', async () => {
    expect(decisionModule.flagValueBeforeSeparator(['open', '--daemon-base-url', 'http://127.0.0.1:9', '--', '--session', 'x'], '--daemon-base-url')).toBe(
      'http://127.0.0.1:9',
    )
    expect(decisionModule.flagValueBeforeSeparator(['open', '--', '--config', '/x'], '--config')).toBeNull()
    const first = await agentSessionName('thread-a', 'device-1')
    const second = await agentSessionName('thread-a', 'device-1')
    expect(first).toBe(second)
    expect(first).toMatch(/^cockpit-[a-f0-9]{24}$/u)
    expect(await agentSessionName('thread-b', 'device-1')).not.toBe(first)
  })
})

describe('agent guide', () => {
  const device: Pick<Device, 'id' | 'name' | 'version' | 'platform' | 'physical'> = {
    id: asDeviceId('sim-1'),
    name: 'iPhone 15',
    version: 'iOS 18.0',
    platform: 'ios',
    physical: false,
  }

  it('gives the exact bound command, ordered examples, platform note and the plain security note', () => {
    const guide = agentOpenGuide({ device, command: '/tmp/data/agent/targets/s/agent-device' })
    expect(guide).toContain('/tmp/data/agent/targets/s/agent-device')
    expect(guide).toContain('iPhone 15 (iOS 18.0)')
    expect(guide).toContain('Device panel')
    expect(guide).toContain('Do not pass platform, udid, serial, config or session flags')
    expect(guide).toContain('open <bundle-or-package-id>')
    const ordered = [
      'open <bundle> --relaunch',
      'open <bundle> <deep-link-url>',
      'snapshot -i',
      'press "@e3" --settle',
      'fill "@e5" "text" --settle',
      'alert accept',
      'settings appearance dark',
      'screenshot ./shot.png',
      'record start --scope device /tmp/run.mp4',
      'install <app> <path-to-.app-or-.apk>',
    ]
    const positions = ordered.map(line => guide.indexOf(line))
    expect(positions.every(position => position >= 0)).toBe(true)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
    expect(guide).toContain('Prefer snapshot refs over coordinates')
    expect(guide).toContain('xcrun simctl')
    expect(guide).toContain('idb')
    expect(guide).toContain('adb')
    expect(guide).toContain('DEVICE_IN_USE')
    expect(guide).toContain('XCTest runner')
    expect(guide).toContain('--pixel-density 3')
    expect(guide).toContain('not a security lock')
    expect(guide).toContain('free shell on this computer can get around it')
  })

  it('tells the agent how to see a screenshot file and to write command screenshots inside the workspace', () => {
    const guide = agentOpenGuide({ device, command: '/tmp/data/agent/targets/s/agent-device' })
    expect(guide).toContain('To see the picture, open the returned `path` with your image reading tool (Read, view_image)')
    expect(guide).toContain(
      'call `artifacts_get` with `{ id }`, the part of the returned `uri` after `artifact:`, and the picture is attached to your next step',
    )
    expect(guide).toContain('`/tmp/data/agent/targets/s/agent-device screenshot <file>`')
    expect(guide).toContain('must be inside the workspace, or a tool confined to the workspace cannot open it')
    expect(guide).not.toContain('/tmp/shot.png')
  })

  it('quotes a command path with spaces in the examples and leaves ordinary paths plain', () => {
    const command = '/tmp/my tools/agent-device'
    const guide = agentOpenGuide({ device, command })
    expect(guide).toContain("'/tmp/my tools/agent-device' open <bundle-or-package-id>")
    expect(guide).not.toContain(`\`${command} open`)

    const plain = agentOpenGuide({ device, command: '/tmp/data/agent-device' })
    expect(plain).toContain('`/tmp/data/agent-device open <bundle-or-package-id>`')
    expect(plain).not.toContain("'/tmp/data/agent-device'")
  })

  it('starts with a holder warning when one is given and notes the Android first use', () => {
    const guide = agentOpenGuide({
      device: { ...device, platform: 'android', name: 'Pixel 8', version: 'Android 15', physical: false },
      command: '/bin/agent',
      leadingWarning: 'Thread thread-2 also has this device open and may be driving it.',
    })
    expect(guide.startsWith('Thread thread-2 also has this device open')).toBe(true)
    expect(guide).toContain('snapshot helper')
    expect(guide).not.toContain('XCTest runner')
  })
})

describe('agent instructions document', () => {
  const enabled = { ...defaultDeviceCockpitSettings, useDevices: true, agentAccess: true }

  it('states every agent rule in its own words', () => {
    const text = agentInstructionsText()
    expect(text).toContain('tools_call')
    expect(text).toContain('device.list')
    expect(text).toContain('device_list')
    expect(text).toContain('device_open')
    expect(text).toContain('device_screenshot')
    expect(text).toContain('artifacts_get')
    expect(text).toContain('view_image')
    expect(text).toContain('help <command>')
    expect(text).toContain('open <app>` first')
    expect(text).toContain('xcrun simctl')
    expect(text).toContain('idb')
    expect(text).toContain('adb')
    expect(text).toContain('simctl addmedia')
    expect(text).toContain('simctl keychain add-root-cert')
    expect(text).toContain('memory notes, docs and delegated tasks')
    expect(text).toContain('not that ask')
    expect(text).toContain('rejected or stale selector or input')
    expect(text).toContain('two inputs you sent have no effect')
    expect(text).toContain('quote the error')
    expect(text).toContain('explicitly asked')
    expect(text).toContain('If the platform you need is unavailable')
    expect(text).toContain('give the child the device id')
    expect(text).toContain('do not write ssh or simctl steps')
    expect(text).toContain('not a security lock')
    expect(text).toContain('free shell')
  })

  it('is given only when the thread project allows agents', () => {
    expect(buildAgentInstructionDocument(defaultDeviceCockpitSettings, '/repo')).toBeNull()
    expect(buildAgentInstructionDocument({ ...enabled, useDevices: false }, '/repo')).toBeNull()
    expect(buildAgentInstructionDocument({ ...enabled, agentAccess: false }, '/repo')).toBeNull()
    expect(buildAgentInstructionDocument({ ...enabled, projectAgentAccess: { '/repo': false } }, '/repo')).toBeNull()
    expect(buildAgentInstructionDocument({ ...enabled, agentAccess: false, projectAgentAccess: { '/repo': true } }, '/repo')).not.toBeNull()
    const document = buildAgentInstructionDocument(enabled, '/repo')
    expect(document).not.toBeNull()
    expect(document?.path).toBe(agentInstructionPath)
    expect(document?.reason).toEqual({ _tag: 'Contributed', plugin: 'device-cockpit' })
    expect(document?.tools).toEqual(agentInstructionTools)
    expect(document?.hash).toBe(shortContentHash(agentInstructionsText()))
  })

  it.effect('resolves the project from the thread, then the workspace root, then cwd, and appends the document', () =>
    Effect.gen(function* () {
      const fromThread = yield* resolveAgentInstructionDocument({
        settings: { ...enabled, projectAgentAccess: { '/repo': true } },
        threadId: 'thread-1',
        lookupProject: () => Effect.succeed('/repo'),
        resolveInput: { cwd: '/elsewhere' },
        resolveOutput: { workspaceRoot: '/elsewhere', documents: [] },
      })
      expect(fromThread?.content).toContain('device_open')
      const deniedThread = yield* resolveAgentInstructionDocument({
        settings: { ...enabled, projectAgentAccess: { '/repo': false } },
        threadId: 'thread-1',
        lookupProject: () => Effect.succeed('/repo'),
        resolveInput: { cwd: '/other' },
        resolveOutput: { workspaceRoot: '/other', documents: [] },
      })
      expect(deniedThread).toBeNull()
      const fromWorkspace = yield* resolveAgentInstructionDocument({
        settings: { ...enabled, projectAgentAccess: { '/other': true } },
        threadId: null,
        lookupProject: () => Effect.succeed(null),
        resolveInput: { cwd: '/elsewhere' },
        resolveOutput: { workspaceRoot: '/other', documents: [] },
      })
      expect(fromWorkspace).not.toBeNull()
      const fromCwd = yield* resolveAgentInstructionDocument({
        settings: { ...enabled, projectAgentAccess: { '/elsewhere': true } },
        threadId: 'thread-2',
        lookupProject: () => Effect.succeed(null),
        resolveInput: { cwd: '/elsewhere' },
        resolveOutput: { workspaceRoot: '', documents: [] },
      })
      expect(fromCwd).not.toBeNull()
      const output = {
        workspaceRoot: '/repo',
        documents: [{ path: 'AGENTS.md', scope: 'project' as const, content: 'x', reason: { _tag: 'Ancestor' }, hash: 'abc' }],
      }
      const appended = appendAgentInstructionDocument(output, fromThread)
      expect(appended.documents).toHaveLength(2)
      expect(appendAgentInstructionDocument(output, null)).toBe(output)
    }),
  )
})
