import type { AccountKind } from './contracts.ts'

/** Which kind of account each CLI runtime runs as, unless the `agents` option says otherwise. */
export const defaultAgents = {
  'claude-code': 'claude',
  codex: 'codex',
  opencode: 'opencode',
  copilot: 'copilot',
  vibe: 'vibe',
  antigravity: 'antigravity',
} satisfies Record<string, Exclude<AccountKind, 'api'>>
