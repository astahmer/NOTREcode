import type { ProposedChange } from '@notrecode/kernel/errors'
import type { Schema } from 'effect'
import { fingerprint } from './fingerprint.ts'

/**
 * What an approval binds to (multiplayer M6): the tool, its arguments and the directory it runs in. An approve carries
 * it back, so a decision made on one request never lets another one run. Collisions are not a threat here: the server
 * computes the digest and the page only echoes it.
 */
export const approvalDigest = (request: {
  readonly tool: string
  readonly input: Schema.Json
  readonly cwd: string | null
  readonly change?: ProposedChange | undefined
}): string =>
  fingerprint({
    tool: request.tool,
    input: request.input,
    cwd: request.cwd,
    ...(request.change === undefined ? {} : { change: [request.change.target, request.change.stamp] }),
  })
