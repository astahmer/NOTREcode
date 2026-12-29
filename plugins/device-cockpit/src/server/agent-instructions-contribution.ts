import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect } from 'effect'
import { instructionsResolveStub } from '../contracts/agent-instructions.ts'
import { appendAgentInstructionDocument, resolveAgentInstructionDocument } from '../domain/agent-instructions.ts'
import type { DeviceServiceShape } from './device-service.ts'

export const agentInstructionsContribution = (deviceService: DeviceServiceShape) =>
  contribute(instructionsResolveStub).finalize({
    name: 'device-cockpit-instructions',
    map: (output, input) =>
      Effect.gen(function* () {
        const settings = yield* deviceService.readSettings
        const invocation = yield* CurrentInvocation
        const kernel = yield* Kernel
        const document = yield* resolveAgentInstructionDocument({
          settings,
          threadId: invocation.scope.thread ?? null,
          lookupProject: threadId =>
            kernel.invokeEncoded('threads.get', { thread: threadId }).pipe(
              Effect.map(result => {
                if (typeof result !== 'object' || result === null || !('project' in result)) {
                  return null
                }
                const project = result.project
                return typeof project === 'string' && project !== '' ? project : null
              }),
              Effect.orElseSucceed(() => null),
            ),
          resolveInput: input,
          resolveOutput: output,
        })

        return appendAgentInstructionDocument(output, document)
      }),
  })
