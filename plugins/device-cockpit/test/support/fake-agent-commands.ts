import { Clock, Effect, Ref } from 'effect'
import type { AgentCommandsShape, AgentCommandTarget } from '../../src/server/agent-commands.ts'
import type { AgentCommandBinding } from '../../src/domain/device-agent.ts'
import type { DeviceId } from '../../src/domain/device-values.ts'

type AgentCommandEndReason = 'thread' | 'device' | 'session' | 'all' | 'replaced'

interface RecordedAgentCommandEnd {
  readonly command: string
  readonly threadId: string
  readonly deviceId: DeviceId
  readonly reason: AgentCommandEndReason
}

export interface FakeAgentCommandsShape extends AgentCommandsShape {
  readonly created: Effect.Effect<ReadonlyArray<AgentCommandBinding>>
  readonly ended: Effect.Effect<ReadonlyArray<RecordedAgentCommandEnd>>
}

const safePart = (value: string): string => encodeURIComponent(value).replaceAll('%', '_')

export const makeFakeAgentCommands = (options: { readonly baseDir?: string } = {}): Effect.Effect<FakeAgentCommandsShape> =>
  Effect.gen(function* () {
    const baseDir = options.baseDir ?? '/tmp/fake-device-cockpit/agent-commands'
    const active = yield* Ref.make<ReadonlyArray<AgentCommandBinding>>([])
    const created = yield* Ref.make<ReadonlyArray<AgentCommandBinding>>([])
    const ended = yield* Ref.make<ReadonlyArray<RecordedAgentCommandEnd>>([])
    const counter = yield* Ref.make(0)

    const recordEnd = (bindings: ReadonlyArray<AgentCommandBinding>, reason: AgentCommandEndReason) =>
      Ref.update(ended, previous => [
        ...previous,
        ...bindings.map(binding => ({ command: binding.command, threadId: binding.threadId, deviceId: binding.deviceId, reason })),
      ])

    const removeWhere = (
      predicate: (binding: AgentCommandBinding) => boolean,
      reason: AgentCommandEndReason,
    ): Effect.Effect<ReadonlyArray<AgentCommandBinding>> =>
      Effect.gen(function* () {
        const current = yield* Ref.get(active)
        const matched = current.filter(predicate)
        if (matched.length === 0) {
          return matched
        }
        yield* Ref.set(
          active,
          current.filter(binding => !predicate(binding)),
        )
        yield* recordEnd(matched, reason)

        return matched
      })

    const endWhere = (
      predicate: (binding: AgentCommandBinding) => boolean,
      reason: AgentCommandEndReason,
      condition?: Effect.Effect<boolean>,
    ): Effect.Effect<ReadonlyArray<AgentCommandBinding>> =>
      condition === undefined
        ? removeWhere(predicate, reason)
        : Effect.flatMap(condition, shouldEnd => (shouldEnd ? removeWhere(predicate, reason) : Effect.succeed<ReadonlyArray<AgentCommandBinding>>([])))

    return {
      active: Ref.get(active),
      create: (target: AgentCommandTarget) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(active)
          const existing = current.find(
            binding => binding.threadId === target.threadId && binding.deviceId === target.deviceId && binding.platform === target.platform,
          )
          if (existing !== undefined) {
            return existing
          }
          yield* removeWhere(binding => binding.threadId === target.threadId && binding.deviceId === target.deviceId, 'replaced')
          const index = yield* Ref.updateAndGet(counter, value => value + 1)
          const now = yield* Clock.currentTimeMillis
          const binding: AgentCommandBinding = {
            command: `${baseDir}/${safePart(target.threadId)}-${safePart(target.deviceId)}-${index}.sh`,
            threadId: target.threadId,
            deviceId: target.deviceId,
            platform: target.platform,
            createdAt: now,
          }
          yield* Ref.update(active, current => [...current, binding])
          yield* Ref.update(created, current => [...current, binding])

          return binding
        }),
      endForThread: (threadId, condition) => endWhere(binding => binding.threadId === threadId, 'thread', condition),
      endForDevice: (deviceId, condition) => endWhere(binding => binding.deviceId === deviceId, 'device', condition),
      endForSession: (threadId, deviceId, condition) =>
        endWhere(binding => binding.threadId === threadId && binding.deviceId === deviceId, 'session', condition),
      endAll: removeWhere(() => true, 'all'),
      created: Ref.get(created),
      ended: Ref.get(ended),
    }
  })
