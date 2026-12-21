import type { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'

/**
 * `notre agent children --brief`: one row per child, what an orchestrator otherwise cut out of the JSON with jq. The
 * delegated run's state, the child's latest run's state (a steer or a wake runs after it), where that turn was routed, how
 * long ago the child last answered and the first line of that answer.
 */
export const childrenBrief: RenderSpec = {
  _tag: 'Text',
  lines: [
    {
      each: '',
      empty: 'no subagent on this thread',
      lines: [
        '{threadId|head:8} {title|brief:24|pad:24} {state|pad:9} {runState|default:-|pad:9} {account|default:-} {model|default:-} {lastMessageAt|ago|default:-} · {result|firstLine|brief:60|default:-}',
      ],
    },
  ],
}
