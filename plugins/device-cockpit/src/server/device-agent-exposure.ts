import { CurrentInvocation } from '@notrecode/kernel/invocation'
import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import { Effect } from 'effect'
import { deviceAgentOperations } from '../contracts/device-agent-operations.ts'
import { deviceAgentToolsVisible } from '../domain/device-agent-access.ts'
import type { DeviceCockpitSettings } from '../domain/device-settings.ts'
import { lookupDeviceAgentThread } from './device-agent-host.ts'

const deviceAgentOperationIds: ReadonlySet<string> = new Set(deviceAgentOperations.map(operation => operation.id))

const isDeviceAgentExposure = (entry: Exposure): boolean => entry._tag === 'Tool' && deviceAgentOperationIds.has(entry.operation)

const filterDeviceAgentExposures = (entries: ReadonlyArray<Exposure>, visible: boolean): ReadonlyArray<Exposure> =>
  visible ? entries : entries.filter(entry => !isDeviceAgentExposure(entry))

export const filterDeviceAgentExposuresForCaller = Effect.fnUntraced(function* (entries: ReadonlyArray<Exposure>, settings: DeviceCockpitSettings) {
  const invocation = yield* CurrentInvocation
  const thread = invocation.scope.thread
  if (thread === undefined || thread === '') {
    return entries
  }
  const scopeProject = invocation.scope.project
  const projectId =
    scopeProject !== undefined && scopeProject !== ''
      ? scopeProject
      : Object.keys(settings.projectAgentAccess).length > 0
        ? ((yield* lookupDeviceAgentThread(thread))?.project ?? null)
        : null

  return filterDeviceAgentExposures(entries, deviceAgentToolsVisible(settings, projectId))
})
