import { withInvocation } from '@notrecode/kernel/invocation'
import { agent } from '@notrecode/kernel-test/invocation'

export const asBuilder = withInvocation(agent('agent:builder', { scope: { project: 'notrecode', thread: 'th-1' }, correlationId: 'turn-42' }))
