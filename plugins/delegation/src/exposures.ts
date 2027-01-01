import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog’s delegation rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'agent.timeLimit',
    render: { _tag: 'Text', lines: ['{childThreadId}\ttime limit: {endsAt|time|default:none}'] },
  },

  {
    _tag: 'Tool',
    operation: 'delegation.activity',
    render: {
      _tag: 'Table',
      columns: [
        { label: 'SUBAGENT', value: '{title|brief:40}' },
        { label: 'MODEL', value: '{model}' },
        { label: 'TOOLS', value: '{toolCalls}' },
        { label: 'LATEST', value: '{lastMessage|brief:60}' },
      ],
      empty: 'no subagent of this thread is working',
    },
  },

  {
    _tag: 'Tool',
    operation: 'delegation.turnChildren',
    render: {
      _tag: 'Table',
      columns: [
        { label: 'STATE', value: '{state}' },
        { label: 'SOURCE', value: '{source}' },
        { label: 'TASK', value: '{task|brief:50}' },
        { label: 'RESULT', value: '{result|brief:60}' },
      ],
      empty: 'this turn started no subagent',
    },
  },

  {
    _tag: 'Tool',
    operation: 'delegation.callSubagents',
    render: {
      _tag: 'Text',
      lines: [{ each: 'calls', lines: ['{_tag}\t{name|default:-}\t{state|default:-}'], empty: 'no external subagent call was made on this thread.' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'delegation.fill',
    render: {
      _tag: 'Text',
      lines: [
        'active {active} · load {load|default:-} · ready {ready} · refused {refused}',
        { each: 'started', lines: ['started b:{itemId} → {threadId}'], empty: 'started nothing' },
        { each: 'failed', lines: ['failed b:{itemId}: {message}'] },
      ],
    },
  },

  {
    _tag: 'View',
    operation: 'delegation.pageTurnChildren',
    reason: 'page-only: the Subagents panels read a whole page of turns at once; delegation.turnChildren is the tool',
  },

  {
    _tag: 'Internal',
    operation: 'delegation.subagentsWatch',
    reason: 'subscription: the Subagents panels follow every listed thread live; delegation.threadSubagents is the exposed read',
  },

  {
    _tag: 'Internal',
    operation: 'delegation.settled',
    reason: 'stream: headless chat and the Subagents panels follow the subagent tree until quiet; delegation.activity is the exposed read',
  },

  { _tag: 'Internal', operation: 'delegation.report', reason: 'the trigger agent.delegate creates calls it to wake the coordinator' },

  {
    _tag: 'Internal',
    operation: 'delegation.childCounts',
    reason: 'Internal to `threads.facts`: how many subagents each of these threads delegated to, in one grouped read; not a tool of its own',
  },

  {
    _tag: 'Internal',
    operation: 'delegation.childThreads',
    reason: 'Internal to `goals.brief`: the threads a thread delegated to, by id alone; agent.children is the exposed read',
  },

  {
    _tag: 'Internal',
    operation: 'delegation.lineage',
    reason: 'Internal to presence: whose subagent each delegated run is, so it reads as its coordinator’s agent; not a tool of its own',
  },

  {
    _tag: 'View',
    operation: 'delegation.startSuggested',
    reason: 'The suggested task card’s buttons call it; a person starts a task there and an agent caller is refused',
  },

  {
    _tag: 'View',
    operation: 'delegation.suggestedState',
    reason: 'The suggested task card reads which tasks already started; a card’s own view',
  },
]
