import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** A thread id argument that falls back to the thread of the agent turn the command runs in. */
const threadArgument = (field: string) => ({ field, env: 'NOTRE_THREAD_ID' })

/** The harness catalog's usage rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'usage.report',
    render: {
      _tag: 'Table',
      rows: 'groups',
      columns: [
        { label: 'GROUP', value: '{key|default:(none)}' },
        { label: 'CALLS', value: '{calls}' },
        { label: 'IN', value: '{inputTokens}' },
        { label: 'OUT', value: '{outputTokens}' },
        { label: 'CACHED', value: '{cachedTokens}' },
        { label: 'COST', value: '{costMicros|dollars}' },
        { label: 'EST', value: '{estimatedCalls|unless:0}' },
      ],
      empty: 'no usage recorded yet; a model call records it (for example `notre chat new "hi"`).',
      after: [{ status: '[[{@count|unless:0} group(s)]]' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.dashboard',
    render: {
      _tag: 'Table',
      rows: 'rows',
      columns: [
        { label: 'GROUP', value: '{key|default:(none)}' },
        { label: 'REQUESTS', value: '{requests}' },
        { label: 'FAILED', value: '{failures|unless:0}' },
        { label: 'THREADS', value: '{threads}' },
        { label: 'IN', value: '{inputTokens}' },
        { label: 'CACHED', value: '{cachedTokens}' },
        { label: 'OUT', value: '{outputTokens}' },
        { label: 'COST', value: '{costMicros|dollars}' },
      ],
      empty: 'no model call in this window; a model call records one (for example `notre chat new "hi"`).',
      after: [
        {
          status:
            '{totals.requests} request(s) · {totals.costMicros|dollars}; the previous window: {previous.requests} request(s) · {previous.costMicros|dollars}',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.cacheFalls',
    render: {
      _tag: 'Table',
      rows: 'models',
      columns: [
        { label: 'MODEL', value: '{model}' },
        { label: 'STATE', value: '{state}' },
        { label: 'CALLS', value: '{calls}' },
        { label: 'HIT', value: '{hit|default:(none)}' },
        { label: 'USUAL', value: '{usual|default:(none)}' },
        { label: 'CAUSE', value: '{cause|default:(none)}' },
      ],
      empty: 'no model had enough calls on this day to judge its cache hit (the `cacheAlert.minCalls` setting says how many).',
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.quotaForecast',
    render: {
      _tag: 'Table',
      rows: 'accounts',
      columns: [
        { label: 'ACCOUNT', value: '{name}' },
        { label: 'WINDOW', value: '{window.label|default:no reading}' },
        { label: 'USED', value: '[[{window.used|fixed:0}%]]' },
        { label: 'RUNS OUT', value: '{window.runsOutAt|until}' },
        { label: 'RESETS', value: '{window.resetsAt|until}' },
        { label: 'AT RESET', value: '[[{window.usedAtReset|fixed:0}%]]' },
      ],
      empty: 'no AI account to forecast; run notre setup to add one.',
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.quotaRises',
    render: {
      _tag: 'Table',
      rows: 'rises',
      columns: [
        { label: 'WINDOW', value: '{label}' },
        { label: 'FROM', value: '{from|time}' },
        { label: 'TO', value: '{to|time}' },
        { label: 'USED', value: '{fromPercent}% → {toPercent}%' },
        { label: 'REQUESTS', value: '{requests}' },
        { label: 'TOKENS', value: '{tokens}' },
      ],
      empty: 'no quota window rose in this window.',
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.requests',
    render: {
      _tag: 'Table',
      rows: 'requests',
      columns: [
        { label: 'AT', value: '{at|time}' },
        { label: 'MODEL', value: '{model}' },
        { label: 'PURPOSE', value: '{purpose|default:other}' },
        { label: 'IN', value: '{inputTokens}' },
        { label: 'CACHED', value: '{cachedTokens}' },
        { label: 'OUT', value: '{outputTokens}' },
        { label: 'COST', value: '{costMicros|dollars}' },
        { label: 'MS', value: '{durationMs|default:-}' },
        { label: 'TTFT', value: '{ttftMs|default:-}' },
        { label: 'OUTCOME', value: '{outcome}[[ {reason}]]' },
      ],
      empty: 'no model call matches; a model call records one (for example `notre chat new "hi"`).',
      after: [{ status: '{total} call(s): {outcomes.succeeded} succeeded, {outcomes.failed} failed, {outcomes.aborted} aborted' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.thread',
    cli: { capabilities: [], positional: [threadArgument('threadId')] },
    render: {
      _tag: 'Text',
      lines: [
        '[[{turns} turn(s) · ]]{steps} step(s) · {tokens} tok[[ · cache hit {cacheHit}%]] · {costMicros|dollars}[[ · {tokensPerSecond} tok/s]]',
        { status: 'uncached input {uncachedInputTokens} · cached input {cachedInputTokens} · cache write {cacheWriteTokens} · output {outputTokens}' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.threadTiming',
    cli: { capabilities: [], positional: [threadArgument('threadId')] },
    render: {
      _tag: 'Text',
      lines: ['LLM {llmMs|default:?} ms · tools {toolMs|default:?} ms · TTFT {ttftMs|default:?} ms · {tokensPerSecond|default:?} tok/s'],
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.threadRoutes',
    cli: { capabilities: [], positional: [threadArgument('threadId')] },
    render: {
      _tag: 'Table',
      rows: 'routes',
      columns: [
        { label: 'ACCOUNT', value: '{account|default:-}' },
        { label: 'MODEL', value: '{model}' },
        { label: 'EFFORT', value: '{effort|default:-}' },
        { label: 'TURNS', value: '{turns|default:-}' },
        { label: 'CALLS', value: '{calls}' },
        { label: 'FIRST', value: '{firstAt|time}' },
        { label: 'LAST', value: '{lastAt|time}' },
      ],
      empty: 'no recorded calls for this thread yet; send it a message first.',
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.import',
    render: {
      _tag: 'Text',
      lines: [
        '[[{dryRun|map:true=dry run · }}]]imported {imported} call(s) from {source}, {skipped} already there · {costMicros|dollars}',
        'from {from|default:-} to {to|default:-} · {total} call(s) with tokens, {excluded} without · {path}',
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.archive',
    render: {
      _tag: 'Text',
      lines: [
        '[[{dryRun|map:true=dry run · }}]]{rows} call(s) on {olderThanDays}+ day old UTC days · {deleted} deleted · {directory}',
        { each: 'days', lines: ['{day}  {rows} call(s)'], empty: 'nothing to archive.' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'usage.restore',
    render: { _tag: 'Text', lines: ['{month}: restored {restored} of {rows} call(s) from {segments} segment(s)'] },
  },

  {
    _tag: 'Tool',
    operation: 'usage.putBack',
    render: {
      _tag: 'Table',
      rows: 'left',
      columns: [
        { label: 'LEFT AS IT IS', value: '{day}' },
        { label: 'WHY', value: '{reason}' },
      ],
      after: [{ status: '{days|count} day(s) have their old sums again' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.check',
    render: {
      _tag: 'Table',
      rows: 'wrong',
      columns: [
        { label: 'AT', value: '{at|time}' },
        { label: 'THREAD', value: '{thread}' },
        { label: 'FAULT', value: '{fault}' },
        { label: 'CERTAINTY', value: '{certainty}' },
        { label: 'RECORDED', value: '{recorded.costMicros|dollars}' },
        { label: 'SHOULD BE', value: '{should.costMicros|dollars|default:?}' },
        { label: 'PROOF', value: '{proof}' },
      ],
      after: [
        { status: '{wrong|count} of {checked} Claude Code call(s) of {days} · nothing was changed' },
        {
          when: '{unread|count|unless:0}',
          lines: ['{unread|count} archived thread(s) have their messages in a file, so nothing in them is proven: open one and check again'],
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.correct',
    render: {
      _tag: 'Table',
      rows: 'calls',
      columns: [
        { label: 'AT', value: '{at|time}' },
        { label: 'THREAD', value: '{thread}' },
        { label: 'FAULT', value: '{fault}' },
        { label: 'FROM', value: '{from.costMicros|dollars}' },
        { label: 'TO', value: '{to.costMicros|dollars}' },
        { label: 'PROOF', value: '{proof}' },
      ],
      after: [
        {
          status:
            '{changed} of {calls|count} call(s) of {days} changed · {before.costMicros|dollars} -> {after.costMicros|dollars} · longest step {longestHoldMs} ms',
        },
        { when: '{dryRun}', lines: ['Nothing was changed: add --apply to change them'] },
        {
          when: '{stopped}',
          lines: ['Stopped: a step took {longestHoldMs} ms, longer than 200. Run it again in a calmer moment: it goes on with the calls that are left'],
        },
        '{copyRows} backlog receipt(s) searched for each changed call (10,000 at most)',
        { when: '{left|count|unless:0}', lines: ['{left|count} call(s) stayed as they are; --json says why'] },
        { when: '{unsure|unless:0}', lines: ['{unsure} more call(s) may be wrong without proof and stay as they are: notre usage check {days}'] },
        {
          when: '{unread|count|unless:0}',
          lines: ['{unread|count} archived thread(s) have their messages in a file, so nothing in them is proven: open one and run it again'],
        },
      ],
    },
  },

  { _tag: 'Internal', operation: 'usage.watchThread', reason: 'subscription: the line under the message box follows it; usage.thread is the exposed read' },

  { _tag: 'Internal', operation: 'usage.copyRows', reason: 'asked by usage.correct before it starts; its answer shows the count' },

  { _tag: 'Internal', operation: 'usage.correctCopies', reason: 'asked by usage.correct for each call it changes; usage.correct is the exposed way' },

  { _tag: 'Internal', operation: 'usage.record', reason: 'model adapters record each call; usage.report is the exposed read' },
]
