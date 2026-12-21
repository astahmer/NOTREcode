import { agentEvents, agentRun, agentsList } from '@notrecode/agent-loop/contracts'
import type { AnyOperation } from '@notrecode/kernel/operation'
import { runsList } from '@notrecode/runs/contracts'
import { messagesSend, messagesWatch } from '@notrecode/threads/contracts'

/**
 * The operations a recorded web session calls, so the player decodes the archive through exactly the contracts that
 * produced it. A call this list does not name is reported as unsupported by the fold instead of being answered with a
 * guessed value (`player.ts`).
 */
export const webReplayOperations: ReadonlyArray<AnyOperation> = [agentsList, messagesWatch, agentEvents, runsList, messagesSend, agentRun]
