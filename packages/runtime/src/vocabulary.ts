/**
 * The vocabulary this runtime registers with the kernel: notrecode's scope levels and participant kinds (defined next to
 * the kernel as data, re-exported here), and the plugins trusted to turn a human's approval into a grant.
 */
export { coreScopeModel, participantKinds, scopeLevels, type CoreParticipantKind, type CoreScopeLevel } from '@notrecode/kernel/vocabulary'

/**
 * Plugins whose setup may claim the kernel's approval issuer: the agent loop re-runs an approved tool call, code mode
 * resumes an approved program's pending call, the envelopes plugin admits a call inside a scope a human approved once,
 * and code intel applies an approved rename or code action through fs.applyPatch. The Codex and
 * Claude Code runtimes approve one call their turn made over MCP, after a person allowed it on the thread's card. Any other plugin's grant is
 * ignored, so it cannot approve its own calls.
 */
export const approvalIssuers: ReadonlyArray<string> = [
  'agent-loop',
  'codemode',
  'envelopes',
  'code-intel',
  'agent-runtimes-codex',
  'agent-runtimes-claude-code',
]

/**
 * Plugins whose setup may rearrange other plugins' contributions (`arrangeContributions`): the compositions plugin applies
 * the active composition (`operations.configure`, `compositions.*`). Any other plugin's arrangement is ignored.
 */
export const contributionArrangers: ReadonlyArray<string> = ['compositions']
