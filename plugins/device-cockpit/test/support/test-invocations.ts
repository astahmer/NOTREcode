import type { Invocation } from '@notrecode/kernel/invocation'

export const personInvocation: Invocation = {
  participant: { id: 'local', kind: 'human' },
  scope: {},
  correlationId: 'test-person',
}

export const agentInvocation = (threadId = 'thread-1'): Invocation => ({
  participant: { id: 'agent:test', kind: 'agent', onBehalfOf: { id: 'local', kind: 'human' } },
  scope: { thread: threadId },
  correlationId: 'test-agent',
})

export const serviceInvocation: Invocation = {
  participant: { id: 'http-stream-link', kind: 'service' },
  scope: {},
  correlationId: 'test-service',
}
