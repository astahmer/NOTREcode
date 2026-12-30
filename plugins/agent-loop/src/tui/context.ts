import type { TuiContextSource, TuiFeatureSpec } from '@notrecode/cli-plugin/tui'
import { Effect } from 'effect'
import { agentContext } from '../context-contracts.ts'

/**
 * The status line's mode chip and the context the shell waits on: one read of the open thread's context, which agent-loop
 * owns. The shell draws the chip and holds the read's message id; it never names `agent.context` itself.
 */

const read: TuiContextSource['read'] = options =>
  Effect.map(options.connection.invoke(agentContext, { threadId: options.thread, summary: true }), context => ({
    through: context.through,
    mode: context.mode,
    contextUsed: context.window.percent,
    tokens: context.window.used,
  }))

const context: TuiContextSource = { read }

/** The `./tui/context` module `notrecode.tui` declares: the TUI loads it the first time it opens a thread. */
const contextFeature: TuiFeatureSpec = {
  id: 'context',
  context,
}

export default contextFeature
