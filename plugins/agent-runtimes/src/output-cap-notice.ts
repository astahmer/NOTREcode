import { AskedAddress } from '@notrecode/runtime-contracts/asked-address'
import { outputCapStoppedKind } from '@notrecode/agent-runtime-contracts/ids'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { withInvocation } from '@notrecode/kernel/invocation'
import { messagesSend } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { claimStoppedNotice } from './output-cap-counts.ts'

/** The text the thread shows once for the installation: the sessions go back to today's behaviour, and how the trial ends. */
export const outputCapStoppedText =
  'The long-output trial stopped: too many of the results it cut were read again. All sessions go back to no cap. Removing `claudeOutputCapTrial` ends the trial. `claudeOutputCap 0` on one thread turns the cap off there.'

/**
 * Posts the trial-stopped notice to the thread whose turn saw the trial stop, once per installation: the first claim of the
 * installation's marker posts it, every later one does nothing. A notice that cannot be posted is logged by the caller.
 */
export const postOutputCapStopped = Effect.fn('output cap trial stopped notice')(function* (input: { readonly threadId: string; readonly home: string }) {
  const kernel = yield* Kernel
  if (!(yield* claimStoppedNotice(input.home))) return false
  const key = `output-cap-stopped:${input.threadId}`
  yield* kernel
    .invoke(messagesSend, {
      thread: input.threadId,
      parts: [
        { _tag: 'Text', text: outputCapStoppedText },
        { _tag: 'Extension', kind: outputCapStoppedKind, data: {} },
      ],
    })
    .pipe(
      AskedAddress.ownRow(messagesSend.id, input.threadId),
      withInvocation({ participant: { id: 'agent:claude-code', kind: 'agent' }, scope: { thread: input.threadId }, correlationId: key }),
    )

  return true
})
