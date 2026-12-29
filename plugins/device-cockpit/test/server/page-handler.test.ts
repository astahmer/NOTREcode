import { describe, expect, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect, Stream } from 'effect'
import { deviceCockpitEventLogWatch } from '../../src/contracts/operations/event-log.ts'
import { deviceCockpitOpen } from '../../src/contracts/operations/sessions.ts'
import { makeFakeDeviceService } from '../support/fake-device-service.ts'
import { agentInvocation, personInvocation } from '../support/test-invocations.ts'
import { pageHandlerEntries } from '../../src/server/handlers/index.ts'

const parseTagOf = (value: unknown): string | undefined =>
  typeof value === 'object' && value !== null && '_tag' in value && typeof value._tag === 'string' ? value._tag : undefined

const entries = () => Effect.map(makeFakeDeviceService(), service => pageHandlerEntries(service))

describe('page handler guard', () => {
  it.effect('refuses malformed unary input to an agent before decoding', () =>
    Effect.gen(function* () {
      const entry = (yield* entries()).find(candidate => candidate.operation.id === deviceCockpitOpen.id)
      if (entry === undefined || !('invoke' in entry)) {
        throw new Error('missing open handler')
      }
      const error = yield* Effect.flip(withInvocation(agentInvocation())(entry.invoke({})))
      expect(parseTagOf(error)).toBe('DeviceCockpitPersonOnly')
    }),
  )

  it.effect('answers malformed unary input to a person with a typed refusal', () =>
    Effect.gen(function* () {
      const entry = (yield* entries()).find(candidate => candidate.operation.id === deviceCockpitOpen.id)
      if (entry === undefined || !('invoke' in entry)) {
        throw new Error('missing open handler')
      }
      const error = yield* Effect.flip(withInvocation(personInvocation)(entry.invoke({})))
      expect(parseTagOf(error)).toBe('DeviceInputInvalid')
    }),
  )

  it.effect('guards a stream before decoding and answers malformed stream input with a typed refusal', () =>
    Effect.gen(function* () {
      const entry = (yield* entries()).find(candidate => candidate.operation.id === deviceCockpitEventLogWatch.id)
      if (entry === undefined || entry.kind !== 'stream') {
        throw new Error('missing event log handler')
      }
      const agentError = yield* Effect.flip(withInvocation(agentInvocation())(Stream.runCollect(Stream.take(entry.stream({}), 1))))
      expect(parseTagOf(agentError)).toBe('DeviceCockpitPersonOnly')
      const personError = yield* Effect.flip(withInvocation(personInvocation)(Stream.runCollect(Stream.take(entry.stream({}), 1))))
      expect(parseTagOf(personError)).toBe('DeviceInputInvalid')
    }),
  )
})
