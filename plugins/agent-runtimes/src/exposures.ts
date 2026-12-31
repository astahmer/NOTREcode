import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog's agent-runtimes rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  { _tag: 'Tool', operation: 'agent.external.sessions.unposted' },

  { _tag: 'Tool', operation: 'agent.external.sessions.wake' },

  {
    _tag: 'Internal',
    operation: 'agent.external.handover',
    reason: 'server handoff seam: the draining `notre serve` hands its kept external CLI turns to the successor',
  },

  {
    _tag: 'Internal',
    operation: 'agent.external.cacheWarm.claim',
    reason:
      'seam: the keep-warm call of a Claude Code turn asks before each due call whether its turn is still the newest; no agent or person calls it, the warmer does',
  },

  {
    _tag: 'Internal',
    operation: 'agent.codex.guardHook',
    reason:
      'seam: the Codex agent CLI reads, trusts or revokes its guard hook in one Codex home; accounts.guardHook and its trust and revoke are the exposed person-only actions',
  },
]
