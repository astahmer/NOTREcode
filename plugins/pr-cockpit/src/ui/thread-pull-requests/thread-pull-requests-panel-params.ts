import { Option, Schema } from 'effect'
import { ThreadId } from '../../domain/thread-pull-request-link.ts'

const decodePanelParams = Schema.decodeUnknownOption(Schema.Struct({ threadId: ThreadId }))

export const readThreadPullRequestsPanelParams = (params: Readonly<Record<string, string>>): Option.Option<ThreadId> =>
  Option.map(decodePanelParams(params), decoded => decoded.threadId)
