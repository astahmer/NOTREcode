import { isNotExposed } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { queueOff } from '../landing-model.ts'

/**
 * What a Land that did not queue says, in the page's words. `landing.enqueue` missing from what this installation serves
 * (integration-queue off, or a credential whose ceiling leaves it out) is the one denial the person fixes in Settings,
 * so it says so; every other refusal — a member without access, a connection at its in-flight limit, a spent credential
 * — keeps its own reason and hint, since none of them means the queue is off.
 *
 * The thread's Land (`ui/workspace-chip.ts`) and the board's (`ui/workspaces.ts`) both answer through here: one place
 * decides what a refused Land means, so the two can never say different things about the same refusal.
 */
export const landRefusal = (error: unknown): string => (isNotExposed(error) ? queueOff : describeError(error))
