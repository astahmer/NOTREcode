import { Schema } from 'effect'

/** The prefix of the run kinds external CLI turns run as. */
export const externalTurnKind = 'agent.external'

/**
 * The run kind of one agent's CLI turns (`agent.external.claude-code`). One kind per agent, so several external runtimes
 * load side by side (each registers its own `runs.body` impl) and each recognizes only the runs it can interrupt.
 */
export const externalTurnKindOf = (agentId: string) => `${externalTurnKind}.${agentId}`

/** The agent ids the built-in runtimes serve. `agent.run`'s match key is the agent id, so each one is its own impl. */
export const claudeCodeAgentId = 'claude-code'
export const codexAgentId = 'codex'
export const opencodeAgentId = 'opencode'
export const copilotAgentId = 'copilot'
export const vibeAgentId = 'vibe'
export const piAgentId = 'pi'
export const antigravityAgentId = 'antigravity'

/** The `Extension` part kind that stores a CLI's own session id in the thread, so the next turn can `--resume` it. */
export const sessionMarkerKind = 'agent.external.session'

export const claudeCodeProtocolId = 'claude-code'
export const codexProtocolId = 'codex'
export const opencodeProtocolId = 'opencode'
export const copilotProtocolId = 'copilot'
export const vibeProtocolId = 'vibe'
export const piProtocolId = 'pi'
export const antigravityProtocolId = 'antigravity'

/**
 * The id a protocol is registered under: the built-ins above, or a third party's own (`amp`, `my-cli`). A protocol
 * id is a plugin setting (`protocol`), so it stays a plain string the registry resolves; `UnknownProtocol` names the ids
 * a boot actually loaded when it does not.
 */
export const ExternalProtocolId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/))
export type ExternalProtocolId = typeof ExternalProtocolId.Type

/** The `Extension` part kind that keeps a CLI session's running spend, so a turn resuming it records only its own. */
export const sessionSpentKind = 'agent.external.spent'

/** What a turn posts a message under: its run's id and the message's place in the CLI's output. Its usage rows have the run's id alone. */
export class TurnMessageId {
  static readonly make = (runId: string, key: string) => `${runId}:${key}`
  /** Whether a run's turn posted the message with this correlation id; one posted without a place has the run's id alone. */
  static readonly isOf = (correlationId: string, runId: string) => correlationId === runId || correlationId.startsWith(TurnMessageId.make(runId, ''))
}

/** Marks a notice of the runtime (why a thread's input waits, a session that cannot be saved): neither an answer nor new input. */
export const unreadNoticeKind = 'agent.external.unread-notice'

/** Marks the notice that the long-output trial stopped drawing new caps for this installation: neither an answer nor new input. */
export const outputCapStoppedKind = 'agent.external.output-cap-stopped'

/** The thread message part a CLI subagent's activity is posted as: `{ parent, activity }`, `parent` the starting call's id. */
export const subagentPartKind = 'agent.subagent'
/**
 * The thread a CLI's own subagent is mirrored into, carried by the parent message that first reports it:
 * `{ parent: <the call that launched it>, threadId }`. A subagent reads as any other thread (owner 2026-12-14).
 */
export const subagentThreadPartKind = 'agent.subagent-thread'
/**
 * The part kind on the first message of a subagent's thread when its runtime named it: `{ title: <the created title> }`,
 * so generated titles can replace it while a chosen title stays.
 */
export const subagentNamedPartKind = 'agent.subagent-named'
