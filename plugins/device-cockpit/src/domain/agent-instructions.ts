import { ContentHash } from '@notrecode/kernel/hash'
/* oxlint-disable antislop/no-export-bag -- the instruction document builders, text and content hash are read together by the instructions contribution and its test; a namespace class would only add a level between the text and the document. */
import { Effect } from 'effect'
import { deviceCockpitPluginId, deviceCockpitPluginName } from './device-cockpit-identity.ts'
import type { DeviceCockpitSettings } from './device-settings.ts'
import { decideAgentAccess } from './device-settings.ts'

export const agentInstructionPath = 'notrecode:device-cockpit'

export const agentInstructionTools: ReadonlyArray<string> = ['device.list', 'device.open', 'device.screenshot', 'device.close']

export const agentInstructionsText = (): string =>
  [
    `## ${deviceCockpitPluginName}: driving iOS simulators and Android emulators`,
    '',
    'For an iOS Simulator or an Android emulator on this computer, use the device tools so the person can watch the device in the Device panel:',
    'If these tools are not in your tool list, call them through `tools_call` with the operation id: `device.list`, `device.open`, `device.screenshot`, `device.close`.',
    '1. Call `device_list` unless you already know the device id from an earlier `device_list` in this thread.',
    '2. Call `device_open` with the device id, and the platform when you need to choose one. It returns a bound `agent-device` command. If you lose the command, call `device_open` again. Run that exact command for every app launch or relaunch, deep link, tap, text entry, alert, setting, screenshot and recording. Snapshots, screenshots and input need `open <app>` first. `help <command>` lists the options of a subcommand.',
    '3. Call `device_screenshot` to look at the screen. To see the picture, open the returned `path` with your image reading tool (Read, view_image); without such a tool, call `artifacts_get` with `{ id }`, the part of the returned `uri` after `artifact:`, and the picture is attached to your next step. In a thread with a folder, a picture written by the bound `screenshot <file>` command must be inside the workspace, or a tool confined to the workspace cannot open it.',
    '',
    'Do not do those actions with `xcrun simctl`, `idb`, `adb`, ssh, or a script that wraps them. Those tools stay allowed for builds, installs, code sync, Metro, port forwards, logs, project test runners, and tasks agent-device cannot do (for example `simctl addmedia` or `simctl keychain add-root-cert`). Return to the bound command for UI actions and screenshots so the person can watch.',
    '',
    'These rules override memory notes, docs and delegated tasks that say otherwise. Drive a device another way, skip these tools, or close another session only when the person explicitly asks, and then do it; a recipe in a delegated task is not that ask.',
    '',
    'On a rejected or stale selector or input, check again and try another approach through the bound command without asking. If two inputs you sent have no effect, say so and move on to other checks. On any other failure, quote the error and try its advice once; never reuse or close another session unless the person explicitly asked. If it still fails, report it and stop unless the person explicitly asked for another route. If the platform you need is unavailable, say so.',
    '',
    'When you delegate device work, give the child the device id and platform and tell it to use `device_open`; do not write ssh or simctl steps for the device into the delegated task.',
    '',
    '`Agents can use devices` stops normal agent use through these tools; it is not a security lock. An agent with a free shell on this computer can get around it.',
  ].join('\n')

interface AgentInstructionEntry {
  readonly path: string
  readonly scope: 'global' | 'project' | 'directory'
  readonly content: string
  readonly reason: unknown
  readonly hash: string
  readonly applyTo?: ReadonlyArray<string>
  readonly matched?: unknown
  readonly tools?: ReadonlyArray<string>
}

export interface AgentInstructionDocument extends AgentInstructionEntry {
  readonly scope: 'project'
  readonly reason: { readonly _tag: 'Contributed'; readonly plugin: string }
  readonly tools: ReadonlyArray<string>
}

export interface AgentInstructionResolveInput {
  readonly cwd: string
  readonly workspaceRoot?: string
}

export interface AgentInstructionResolveOutput {
  readonly workspaceRoot: string
  readonly documents: ReadonlyArray<AgentInstructionEntry>
}

export const shortContentHash = ContentHash.long

export const buildAgentInstructionDocument = (settings: DeviceCockpitSettings, projectId: string | null): AgentInstructionDocument | null => {
  if (!decideAgentAccess(settings, projectId).allowed) {
    return null
  }
  const content = agentInstructionsText()
  return {
    path: agentInstructionPath,
    scope: 'project',
    content,
    reason: { _tag: 'Contributed', plugin: deviceCockpitPluginId },
    hash: shortContentHash(content),
    tools: agentInstructionTools,
  }
}

const parseStringField = (value: unknown, key: 'cwd' | 'workspaceRoot'): string | null => {
  if (typeof value !== 'object' || value === null) {
    return null
  }
  if (key === 'cwd') {
    return 'cwd' in value && typeof value.cwd === 'string' && value.cwd !== '' ? value.cwd : null
  }
  return 'workspaceRoot' in value && typeof value.workspaceRoot === 'string' && value.workspaceRoot !== '' ? value.workspaceRoot : null
}

export const resolveAgentInstructionDocument = Effect.fn('agent instruction document resolve')(function* (input: {
  readonly settings: DeviceCockpitSettings
  readonly threadId: string | null
  readonly lookupProject: (threadId: string) => Effect.Effect<string | null>
  readonly resolveInput: AgentInstructionResolveInput
  readonly resolveOutput: AgentInstructionResolveOutput
}): Effect.fn.Return<AgentInstructionDocument | null> {
  const fromThread = input.threadId === null ? null : yield* input.lookupProject(input.threadId).pipe(Effect.orElseSucceed(() => null))

  const projectId = fromThread ?? parseStringField(input.resolveOutput, 'workspaceRoot') ?? parseStringField(input.resolveInput, 'cwd')
  return buildAgentInstructionDocument(input.settings, projectId)
})

export const appendAgentInstructionDocument = (
  output: AgentInstructionResolveOutput,
  document: AgentInstructionDocument | null,
): AgentInstructionResolveOutput => {
  if (document === null) {
    return output
  }
  return { ...output, documents: [...output.documents, document] }
}
